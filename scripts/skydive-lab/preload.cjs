const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("skydiveLab", {
  getStatus: () => ipcRenderer.invoke("lab:status"),
  setExpanded: (expanded) => ipcRenderer.invoke("lab:expand", expanded),
  setConfig: (cfg) => ipcRenderer.invoke("lab:setConfig", cfg),
  look: (scope) => ipcRenderer.invoke("lab:look", scope),
  prewarmLook: () => ipcRenderer.invoke("lab:prewarmLook"),
  runGoal: (args) => ipcRenderer.invoke("lab:runGoal", args),
  spokenCommand: (payload) => ipcRenderer.invoke("lab:spokenCommand", payload),
  transcribeAudio: (pcmF32ArrayBuffer) => ipcRenderer.invoke("lab:transcribeAudio", pcmF32ArrayBuffer),
  confirmPending: () => ipcRenderer.invoke("lab:confirmPending"),
  cancelPending: () => ipcRenderer.invoke("lab:cancelPending"),
  stop: () => ipcRenderer.invoke("lab:stop"),
  clearDrawings: () => ipcRenderer.invoke("lab:clearDrawings"),
  // Non-blocking Gemini Live Voice WebRTC signaling & tools
  mintLive: () => ipcRenderer.invoke("lab:mintLive"),
  exchangeSdp: (args) => ipcRenderer.invoke("lab:exchangeSdp", args),
  execLiveTool: (call) => ipcRenderer.invoke("lab:execLiveTool", call),
  logVoiceEvent: (ev) => ipcRenderer.invoke("lab:logVoiceEvent", ev),
  setVoiceActive: (active) => ipcRenderer.invoke("lab:setVoiceActive", active),
  // High-Res WebSocket Voice (gemini-3.8-live / gemini-4-live, key stays in main process)
  wsVoiceStart: (opts) => ipcRenderer.invoke("lab:wsVoiceStart", opts),
  wsVoiceStop: () => ipcRenderer.invoke("lab:wsVoiceStop"),
  wsVoiceAudio: (base64Pcm16) => ipcRenderer.send("lab:wsVoiceAudio", base64Pcm16),
  wsVoiceText: (text) => ipcRenderer.invoke("lab:wsVoiceText", text),
  onEvent: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on("lab:event", handler);
    return () => ipcRenderer.removeListener("lab:event", handler);
  },
});
