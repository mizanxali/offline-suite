import type { ComponentType } from 'react';
import { PermissionsAndroid, Platform } from 'react-native';
import { MediaStream, RTCPeerConnection, RTCView, mediaDevices } from 'react-native-webrtc';
import type { RtcApi } from '../shared/media';

// The iPhone's WebRTC: `react-native-webrtc` (linked in clients/mobile), which
// implements the same API the web screen uses (RTCPeerConnection, MediaStream,
// mediaDevices) plus RTCView for drawing a stream. Its classes are typed as
// their own, not the DOM's, so they are cast to the shared shape here. The
// audio session (speaker by default, video chat mode) is set up natively in
// clients/mobile/ios/OfflineSuite/AppDelegate.swift on iPhone and MainActivity.kt on Android.

export type NativeRtc = {
  api: RtcApi;
  RTCView: ComponentType<{
    streamURL: string;
    mirror?: boolean;
    objectFit?: 'contain' | 'cover';
    zOrder?: number;
    style?: object;
  }>;
};

export const native: NativeRtc | null = {
  api: { RTCPeerConnection, MediaStream, mediaDevices } as unknown as RtcApi,
  RTCView: RTCView as unknown as NativeRtc['RTCView'],
};

/**
 * Android: asks for the microphone (and the camera for video) before a call
 * starts or is answered. Asking from inside getUserMedia pauses the activity
 * mid-ring, which ended the first call. iOS prompts on its own. Resolves
 * whether the microphone is allowed; a refused camera only leaves video off.
 */
export async function allowCallMedia(video: boolean): Promise<boolean> {
  if (Platform.OS !== 'android') return true;
  const P = PermissionsAndroid.PERMISSIONS;
  const got = await PermissionsAndroid.requestMultiple(video ? [P.RECORD_AUDIO, P.CAMERA] : [P.RECORD_AUDIO]);
  return got[P.RECORD_AUDIO] === PermissionsAndroid.RESULTS.GRANTED;
}
