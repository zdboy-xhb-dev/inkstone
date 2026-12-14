//! A renderer submission describes a *single* committed surface. Window
//! visibility and matching presentation receipts have separate lifetimes.
use crate::storage::{DocumentReadSession, DocumentViewState};
use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex, Weak};

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct FrameKey {
    pub generation: u32,
    pub viewport: u32,
    pub layout: u32,
    pub paint: u32,
}
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct BodyRect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Stage {
    Loading,
    Body,
    Empty,
    Recovery,
}
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Surface {
    Web,
    Native,
}
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub key: FrameKey,
    pub request_id: Option<String>,
    pub stage: Stage,
    pub surface: Surface,
    pub rect: BodyRect,
    pub view_start: u64,
    pub anchor: u64,
}
#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Presented,
    Superseded,
    Cancelled,
    Timeout,
    Failed,
}
#[derive(Serialize)]
pub struct Receipt {
    pub key: FrameKey,
    pub stage: Stage,
    pub status: Status,
}
impl Candidate {
    pub fn receipt(&self, status: Status) -> Receipt {
        Receipt {
            key: self.key,
            stage: self.stage,
            status,
        }
    }
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartupFlow {
    pub generation: u32,
    pub request_id: Option<String>,
    pub surface: Surface,
    pub preview_pending: bool,
    pub layout: u32,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloseInput {
    pub generation: u32,
    pub sequence: u32,
    pub path: Option<String>,
    pub revision: String,
    pub view: Option<DocumentViewState>,
    pub discarded: bool,
}

pub struct PickerRead {
    pub id: String,
    pub session: DocumentReadSession,
}

#[derive(Default)]
struct Owner {
    generation: u32,
    request_id: Option<String>,
    current: Option<Candidate>,
    // Only the current submission owns a strong reference. Workers must not
    // keep a superseded submission alive while decoding its screenshot.
    work: Arc<()>,
    committed: Option<Stage>,
}
#[derive(Default)]
pub struct Coordinator(Mutex<Owner>);
impl Coordinator {
    pub fn begin(
        &self,
        request_id: Option<&str>,
        native: bool,
        preview_pending: bool,
    ) -> StartupFlow {
        let mut owner = self.0.lock().unwrap();
        // A reload starts a new document realm. A native model, however,
        // survives its WebView and retains the same generation on reconnect.
        if !native || owner.generation == 0 {
            *owner = Owner {
                generation: owner.generation.saturating_add(1),
                request_id: request_id.map(str::to_owned),
                ..Default::default()
            };
        }
        StartupFlow {
            generation: owner.generation,
            request_id: owner.request_id.clone(),
            surface: if native {
                Surface::Native
            } else {
                Surface::Web
            },
            preview_pending,
            layout: 1,
        }
    }
    pub fn generation(&self) -> u32 {
        self.0.lock().unwrap().generation
    }
    pub fn register(&self, c: &Candidate) -> bool {
        let mut state = self.0.lock().unwrap();
        if c.key.generation != state.generation
            || state.generation == 0
            || state.request_id != c.request_id
            || c.key.paint == 0
            || c.key.viewport == 0
            || c.rect.width == 0
            || c.rect.height == 0
            || c.view_start > c.anchor
            || c.surface != Surface::Web
            || (matches!(state.committed, Some(Stage::Body | Stage::Empty))
                && c.stage == Stage::Loading)
            || state.current.as_ref().is_some_and(|previous| {
                c.key.paint <= previous.key.paint
                    || c.key.viewport < previous.key.viewport
                    || c.key.layout < previous.key.layout
                    || (c.stage == Stage::Loading
                        && matches!(previous.stage, Stage::Body | Stage::Empty))
            })
        {
            return false;
        }
        state.current = Some(c.clone());
        state.work = Arc::new(());
        true
    }
    pub fn work(&self, c: &Candidate) -> Weak<()> {
        let state = self.0.lock().unwrap();
        if state.current.as_ref() == Some(c) {
            Arc::downgrade(&state.work)
        } else {
            Weak::new()
        }
    }
    pub fn current(&self, c: &Candidate) -> bool {
        self.0.lock().unwrap().current.as_ref() == Some(c)
    }
    pub fn commit(&self, c: &Candidate) -> bool {
        let mut owner = self.0.lock().unwrap();
        if owner.current.as_ref() != Some(c) {
            return false;
        }
        owner.committed = Some(c.stage);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_late_ring_or_prior_realm_cannot_retire_a_current_body() {
        let flow = Coordinator::default();
        let start = flow.begin(Some("a"), false, true);
        let mut c = Candidate {
            key: FrameKey {
                generation: start.generation,
                viewport: 1,
                layout: 1,
                paint: 1,
            },
            stage: Stage::Loading,
            surface: Surface::Web,
            request_id: Some("a".into()),
            rect: BodyRect {
                x: 0,
                y: 0,
                width: 10,
                height: 10,
            },
            view_start: 0,
            anchor: 0,
        };
        assert!(flow.register(&c));
        let loading = c.clone();
        let ring_work = flow.work(&loading);
        assert_eq!(ring_work.strong_count(), 1);
        c.stage = Stage::Body;
        c.key.paint += 1;
        assert!(flow.register(&c));
        let body_work = flow.work(&c);
        assert_eq!(ring_work.strong_count(), 0);
        assert_eq!(flow.work(&loading).strong_count(), 0);
        assert!(!flow.commit(&loading));
        assert!(flow.commit(&c));
        let mut late = loading;
        late.key.paint = 3;
        assert!(!flow.register(&late));
        assert_eq!(body_work.strong_count(), 1);
        flow.begin(Some("a"), false, false);
        assert_eq!(body_work.strong_count(), 0);
        assert!(!flow.current(&c));
        assert!(!flow.register(&c));
    }
}
