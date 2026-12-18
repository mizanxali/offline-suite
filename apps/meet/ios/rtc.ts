import type { ComponentType } from 'react';
import { MediaStream, RTCPeerConnection, RTCView, mediaDevices } from 'react-native-webrtc';
import type { RtcApi } from '../shared/media';

// The iPhone's WebRTC: `react-native-webrtc` (linked in clients/ios), which
// implements the same API the web screen uses (RTCPeerConnection, MediaStream,
// mediaDevices) plus RTCView for drawing a stream. Its classes are typed as
// their own, not the DOM's, so they are cast to the shared shape here. The
// audio session (speaker by default, video chat mode) is set up natively in
// clients/ios/ios/OfflineSuite/AppDelegate.swift.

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
