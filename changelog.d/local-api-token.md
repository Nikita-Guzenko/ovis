### Added
- On a PC that other local users share, an `api-token` file in the state dir makes local clients
  show that token (`Authorization: Bearer`) before they read or type into a terminal. A Tailscale
  login then counts only from tailscaled's own connection and not for a request from this PC
  itself, and nothing is let in as open before the first pairing. Without the file nothing changes.
