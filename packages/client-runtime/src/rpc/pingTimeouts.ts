// Event loop stalls measured on the Mac that hosts Krish's server: median 5 s, 46 of 261 over 15 s,
// 13 over 30 s, longest 110 s. A busy server is alive, so a socket stays open through them.
// Anywhere but loopback, a half-open path looks the same as a stall, so it gets a minute.
export const PING_TIMEOUT = "60 seconds";
// A dead loopback server closes its socket at once, so silence there only means busy.
export const LOOPBACK_PING_TIMEOUT = "5 minutes";
