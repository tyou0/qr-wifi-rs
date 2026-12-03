// Text for the pre-scan permission checklist. The Rust `permission_status`
// command reports macOS permissions; other platforms report none.

const KINDS = {
  camera: { name: "Camera", why: "Needed to read the QR code." },
  location: {
    name: "Location Services",
    why: "macOS hides Wi-Fi names from apps without it. Your location is not used.",
  },
};

const STATES = {
  prompt: "Not granted yet.",
  denied: "Blocked for QR Wi-Fi RS. Turn it on in System Settings.",
  off: "Location Services is off for this Mac. Turn it on in System Settings.",
};

export function missingPermissions(permissions) {
  return permissions.filter((permission) => permission.state !== "granted");
}

export function describePermission({ kind, state }) {
  const text = KINDS[kind] ?? { name: kind, why: "" };
  return {
    name: text.name,
    detail: `${STATES[state] ?? state} ${text.why}`.trim(),
    canPrompt: state === "prompt",
  };
}
