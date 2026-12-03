// react-native-webrtc puts RTCPeerConnection, MediaStream and navigator.mediaDevices on the global object;
// it has to run before sip.js is loaded (#1108)
import { registerGlobals } from 'react-native-webrtc';
registerGlobals();

import { registerRootComponent } from 'expo';
import { App } from './src/app';

registerRootComponent(App);
