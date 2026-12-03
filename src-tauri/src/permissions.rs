//! macOS privacy permissions needed before camera scanning can connect.
//!
//! Camera access lets the webview read QR frames. Location Services is needed
//! only because CoreWLAN redacts Wi-Fi names without it; no coordinates are
//! requested. Other platforms report no permissions here and use their own
//! camera/Wi-Fi error paths.

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Camera,
    Location,
}

// Only the macOS implementation reports permissions.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Granted,
    /// Not asked yet: the app can show the system prompt.
    Prompt,
    /// Denied or restricted: only System Settings can change it.
    Denied,
    /// Location Services is switched off for the whole Mac.
    Off,
}

#[derive(Debug, Serialize)]
pub struct Permission {
    pub kind: Kind,
    pub state: State,
}

#[cfg(target_os = "macos")]
mod imp {
    use super::{Kind, Permission, State};
    use objc2::{rc::Retained, MainThreadMarker};
    use objc2_av_foundation::{AVAuthorizationStatus, AVCaptureDevice, AVMediaTypeVideo};
    use objc2_core_location::{CLAuthorizationStatus, CLLocationManager};
    use std::cell::RefCell;

    thread_local! {
        // The manager must outlive its request; keep it on the main thread.
        static MANAGER: RefCell<Option<Retained<CLLocationManager>>> = const { RefCell::new(None) };
    }

    fn video() -> &'static objc2_av_foundation::AVMediaType {
        // SAFETY: AVFoundation exports this constant for the process lifetime.
        unsafe { AVMediaTypeVideo }.expect("AVFoundation must export AVMediaTypeVideo")
    }

    fn camera() -> State {
        // SAFETY: class method with a framework-owned media type constant.
        match unsafe { AVCaptureDevice::authorizationStatusForMediaType(video()) } {
            AVAuthorizationStatus::Authorized => State::Granted,
            AVAuthorizationStatus::NotDetermined => State::Prompt,
            _ => State::Denied,
        }
    }

    fn location() -> State {
        // Class methods: no manager on this worker thread. The global switch
        // check can block, which is why `status` runs off the main thread.
        if !unsafe { CLLocationManager::locationServicesEnabled_class() } {
            return State::Off;
        }
        #[allow(deprecated)]
        match unsafe { CLLocationManager::authorizationStatus_class() } {
            CLAuthorizationStatus::AuthorizedAlways
            | CLAuthorizationStatus::AuthorizedWhenInUse => State::Granted,
            CLAuthorizationStatus::NotDetermined => State::Prompt,
            _ => State::Denied,
        }
    }

    pub fn status() -> Vec<Permission> {
        vec![
            Permission {
                kind: Kind::Camera,
                state: camera(),
            },
            Permission {
                kind: Kind::Location,
                state: location(),
            },
        ]
    }

    /// Show the system prompt if the permission was never asked. Main thread only.
    pub fn request(kind: Kind) {
        assert!(
            MainThreadMarker::new().is_some(),
            "permission requests must run on the main thread"
        );
        match kind {
            Kind::Location => MANAGER.with(|slot| {
                let mut slot = slot.borrow_mut();
                // SAFETY: main thread; the thread-local retains the manager
                // until application exit so the prompt is not dismissed.
                let manager = slot.get_or_insert_with(|| unsafe { CLLocationManager::new() });
                if unsafe { manager.authorizationStatus() } == CLAuthorizationStatus::NotDetermined
                {
                    unsafe { manager.requestWhenInUseAuthorization() };
                }
            }),
            Kind::Camera => {
                if camera() == State::Prompt {
                    // The UI polls the status, so the completion has nothing to do.
                    let done = block2::RcBlock::new(|_granted: objc2::runtime::Bool| {});
                    // SAFETY: AVFoundation copies the block and calls it once.
                    unsafe {
                        AVCaptureDevice::requestAccessForMediaType_completionHandler(video(), &done)
                    };
                }
            }
        }
    }

    pub fn open_settings(kind: Kind) -> Result<(), String> {
        let pane = match kind {
            Kind::Camera => "Privacy_Camera",
            Kind::Location => "Privacy_LocationServices",
        };
        let url = format!("x-apple.systempreferences:com.apple.preference.security?{pane}");
        let status = std::process::Command::new("/usr/bin/open")
            .arg(url)
            .status()
            .map_err(|e| format!("Could not open System Settings: {e}"))?;
        if status.success() {
            Ok(())
        } else {
            Err("Could not open System Settings.".into())
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod imp {
    use super::{Kind, Permission};

    pub fn status() -> Vec<Permission> {
        Vec::new()
    }

    pub fn request(_kind: Kind) {}

    pub fn open_settings(_kind: Kind) -> Result<(), String> {
        Ok(())
    }
}

pub use imp::{open_settings, request, status};
