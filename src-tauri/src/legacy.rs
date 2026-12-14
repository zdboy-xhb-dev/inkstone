use std::{
    collections::BTreeMap,
    fs::File,
    io::{BufReader, Read},
    path::Path,
};

use serde::Deserialize;

use crate::{
    storage::{LegacySnapshot, MigrationReport, Storage},
    windows_host::{check_no_reparse, HostResult},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    #[serde(flatten)]
    snapshot: LegacySnapshot,
    #[serde(default)]
    web_storage: BTreeMap<String, String>,
}

pub fn import(storage: &Storage, source: &Path) -> HostResult<MigrationReport> {
    let source = std::path::absolute(source).map_err(|e| e.to_string())?;
    check_no_reparse(&source)?;
    let directory = source.parent().ok_or("无法定位旧版快照目录。")?;
    let file = File::open(&source).map_err(|e| format!("无法读取旧版快照：{e}"))?;
    const MAX_SNAPSHOT: u64 = 640 * 1024 * 1024;
    if file.metadata().map_err(|e| e.to_string())?.len() > MAX_SNAPSHOT {
        return Err("旧版快照超过读取上限。".into());
    }
    let Manifest {
        mut snapshot,
        web_storage,
    } = serde_json::from_reader(BufReader::new(file.take(MAX_SNAPSHOT + 1)))
        .map_err(|e| format!("旧版快照格式无效：{e}"))?;
    let mut errors = snapshot.add_web_storage(web_storage);
    for source in [&mut snapshot.preferences_file, &mut snapshot.workspace_file] {
        let Some(path) = source.as_ref() else {
            continue;
        };
        let path = std::path::absolute(directory.join(path)).map_err(|e| e.to_string())?;
        if path == directory || !path.starts_with(directory) {
            errors.push("旧版配置文件必须位于快照目录内。".into());
            *source = None;
        } else if let Err(error) = check_no_reparse(&path) {
            errors.push(error);
            *source = None;
        } else {
            *source = Some(path);
        }
    }
    let mut report = storage
        .migrate_legacy(&snapshot)
        .map_err(|e| e.to_string())?;
    report.errors.extend(errors);
    Ok(report)
}
