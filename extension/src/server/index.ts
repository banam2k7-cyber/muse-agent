import { createServer } from './app';

async function main() {
  const port = Number(process.env.MUSE_AGENT_PORT || '8766');
  let instance: ReturnType<typeof createServer>;
  const shutdown = () => {
    void instance.stop().finally(() => process.exit(0));
  };
  instance = createServer({ onShutdown: shutdown });
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  await instance.start(port, '127.0.0.1');
}

main().catch(err => {
  console.error(err instanceof Error ? err.stack || err.message : String(err));
  process.exit(1);
});
