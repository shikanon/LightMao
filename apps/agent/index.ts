import { serveDesktopRpc, type ParentPort } from './desktop-rpc.ts';
import { resolve } from 'node:path';
import { createLocalAgent } from './server.ts';
import { installServiceShutdown } from '../../packages/shared/service-lifecycle.ts';
// Launchers pass only client configuration. Never read the API server's .env here.
const { app } = await createLocalAgent({
  dataDir: process.env.LIGHTMAO_DATA_DIR || resolve('.lightmao'),
  apiUrl: process.env.LIGHTMAO_API_URL || 'http://127.0.0.1:4318',
  seedExampleForTests: process.env.LIGHTMAO_QA_SEED_EXAMPLE === '1',
  godotPath: process.env.LIGHTMAO_GODOT_PATH,
  electronPath: process.env.LIGHTMAO_ELECTRON_PATH,
  ffmpegPath: process.env.LIGHTMAO_FFMPEG_PATH,
});
const port = (process as NodeJS.Process & { parentPort?: ParentPort }).parentPort;
if (port) {
  await app.ready();
  const dispose = serveDesktopRpc(app, port);
  installServiceShutdown(() => {
    dispose();
    return app.close();
  });
} else {
  await app.listen({ port: Number(process.env.AGENT_PORT || 4319), host: '127.0.0.1' });
  console.log(`LightMao Agent: ${app.listeningOrigin}`);
  installServiceShutdown(() => app.close());
}
