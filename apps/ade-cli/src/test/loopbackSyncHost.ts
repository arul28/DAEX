// Import this before anything that loads `syncBindHost.ts`, which reads the
// variable once. A measurement host has a fixed PIN and must not be on the LAN.
process.env.ADE_SYNC_BIND_HOST = "127.0.0.1";
