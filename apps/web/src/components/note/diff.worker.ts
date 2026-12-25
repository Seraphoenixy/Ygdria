import { compareContent } from "./diff";
self.onmessage = ({ data }: MessageEvent<[unknown, unknown]>) =>
  self.postMessage(compareContent(...data));
