/**
 * Exposes the narrow `window.dphone` bridge to the sandboxed renderer. No Node or Electron object crosses it.
 */
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import { IPC, type DphoneBridge } from '../shared/bridge';

function subscribe<T>(channel: string, listener: (value: T) => void): () => void {
  const wrapped = (_event: IpcRendererEvent, value: T) => listener(value);
  ipcRenderer.on(channel, wrapped);
  return () => ipcRenderer.removeListener(channel, wrapped);
}

const bridge: DphoneBridge = {
  boot: () => ipcRenderer.invoke(IPC.boot),
  accessToken: (force) => ipcRenderer.invoke(IPC.accessToken, force),
  login: () => ipcRenderer.invoke(IPC.login),
  cancelLogin: () => ipcRenderer.invoke(IPC.cancelLogin),
  logout: () => ipcRenderer.invoke(IPC.logout),
  deviceId: () => ipcRenderer.invoke(IPC.deviceId),
  setDeviceId: (deviceId) => ipcRenderer.invoke(IPC.setDeviceId, deviceId),
  callWork: () => ipcRenderer.invoke(IPC.callWork),
  api: (request) => ipcRenderer.invoke(IPC.api, request),
  crmOpen: (interactionId, moment) => ipcRenderer.invoke(IPC.crmOpen, interactionId, moment),
  ownLease: () => ipcRenderer.invoke(IPC.ownLease),
  setOwnLease: (leaseId) => ipcRenderer.invoke(IPC.setOwnLease, leaseId),
  reportState: (state) => ipcRenderer.send(IPC.reportState, state),
  updateSettings: (patch) => ipcRenderer.invoke(IPC.updateSettings, patch),
  openMicrophoneSettings: () => ipcRenderer.invoke(IPC.openMicrophoneSettings),
  onSession: (listener) => subscribe(IPC.session, listener),
  onAccessToken: (listener) => subscribe(IPC.token, listener),
  onCallAction: (listener) => subscribe(IPC.callAction, listener),
  onSettings: (listener) => subscribe(IPC.settings, listener),
  onShutdown: (listener) => subscribe(IPC.shutdown, listener),
  shutdownDone: () => ipcRenderer.send(IPC.shutdownDone),
};

contextBridge.exposeInMainWorld('dphone', bridge);
