import { defineContentScript } from 'wxt/sandbox';
import { bootstrapPlatformContentScript } from '../src/inpage/content-bootstrap';
import { getPlatformDescriptor } from '../src/platform/registry';

export default defineContentScript({
  matches: [getPlatformDescriptor('aistudio').matchPattern],
  runAt: 'document_idle',
  allFrames: false,

  main(ctx) {
    bootstrapPlatformContentScript(ctx, { platform: 'aistudio' });
  },
});
