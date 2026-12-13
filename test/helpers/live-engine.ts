const INVITE = `ws://room.example/session?room=room-1&token=tok-1#k=${'a'.repeat(43)}&h=${'b'.repeat(43)}`;

Object.defineProperty(globalThis, 'localStorage', {
  value: undefined,
  configurable: true,
  writable: true,
});

const { PeerEngine } = await import('../../vendor/bridge/index.ts');
const { StubEngine } = await import('./stub-engine.ts');

const stuck = process.env['SELVAGE_TEST_ENGINE_STUCK'] === '1';

const announce = process.env['SELVAGE_TEST_ENGINE_ANNOUNCE'];

const engine = new StubEngine({ role: 'host', invite: INVITE, listing: [] });
const held = setInterval(() => undefined, 1_000);
if (process.env['SELVAGE_TEST_CONSOLE_PROBE'] === '1') {
  const originalLog = console.log;
  const probe = setInterval(() => {
    if (console.log === originalLog) return;
    clearInterval(probe);
    console.log('probe-log');
    console.info('probe-info');
    console.debug('probe-debug');
    clearInterval(held);
  }, 10);
}
let announcing: NodeJS.Timeout[] = [];
const disconnect = engine.disconnect.bind(engine);
engine.disconnect = async (): Promise<void> => {
  for (const timer of announcing) {
    clearTimeout(timer);
  }
  announcing = [];
  if (stuck) {
    await new Promise<void>(() => undefined);
    return;
  }
  clearInterval(held);
  await disconnect();
};

PeerEngine.host = (async () => {
  if (announce !== undefined && announce !== '') {
    announcing = [
      setTimeout(() => {
        engine.remote(announce, 'first\n');
        engine.emit({ type: 'documentChanged', path: announce });
      }, 50),
      setTimeout(() => {
        engine.remote(announce, 'first\nsecond\n');
        engine.emit({ type: 'documentChanged', path: announce });
      }, 700),
    ];
  }
  return engine;
}) as unknown as typeof PeerEngine.host;
