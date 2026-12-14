import { textOutline } from './text-outline';
self.onmessage = (event: MessageEvent<{ text: string }>) => {
  self.postMessage(textOutline(event.data.text));
};
