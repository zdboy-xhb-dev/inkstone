#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

macro_rules! startup_phase {
    ($phase:literal) => {
        #[cfg(all(windows, feature = "startup-diagnostic"))]
        crate::startup_trace::phase($phase, None);
    };
    ($phase:literal, $detail:expr) => {
        #[cfg(all(windows, feature = "startup-diagnostic"))]
        crate::startup_trace::phase($phase, Some($detail));
    };
}

mod activation;
mod commands;
mod dialogs;
mod export;
mod i18n;
mod legacy;
mod menus;
#[cfg(feature = "native-startup")]
mod native_body;
#[cfg(feature = "native-startup")]
mod native_host;
#[cfg(feature = "qa")]
mod qa;
mod startup_composition;
mod startup_coordinator;
mod startup_frame;
#[cfg(all(windows, feature = "startup-diagnostic"))]
mod startup_trace;
#[cfg(feature = "native-startup")]
mod startup_window;
mod storage;
mod windows_host;

fn main() {
    #[cfg(all(windows, feature = "startup-diagnostic"))]
    startup_trace::start();
    // Startup failures happen before the profile is readable, so follow the
    // Windows display language until the saved preference takes over.
    i18n::set_language(i18n::Language::system());
    // These externally supplied WebView2 variables override the application's
    // own profile, runtime and browser argument settings. Clear them before
    // constructing Tauri or starting worker threads.
    for name in [
        "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
        "WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER",
        "WEBVIEW2_USER_DATA_FOLDER",
        "WEBVIEW2_BROWSER_EXECUTABLE_FOLDER",
        "WEBVIEW2_WAIT_FOR_SCRIPT_DEBUGGER",
    ] {
        std::env::remove_var(name);
    }
    if let Err(error) = windows_host::run() {
        let message = i18n::format("app.startupError", &[("error", &error)]);
        eprintln!("{message}");
        dialogs::startup_error(&message);
        std::process::exit(1);
    }
}
