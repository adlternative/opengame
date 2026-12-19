import { onTestFinished } from 'vitest';

export function installMotionLane() {
  const meta = document.createElement('meta');
  meta.dataset.motionLane = '1';
  document.head.prepend(meta);
  onTestFinished(() => meta.remove());
}
