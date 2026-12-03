//! GUI command names shared by the build-time ACL and runtime capability.

pub const GUI_COMMANDS: &[&str] = &[
    "get_active_ssid",
    "list_networks",
    "get_credentials",
    "share_current",
    "share_custom",
    "connect_network",
    "decode_qr",
    "permission_status",
    "request_permission",
    "open_permission_settings",
];
