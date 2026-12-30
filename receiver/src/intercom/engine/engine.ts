// Entry of the engine page: wires the AutoAnswerPhone to the main process.
import { ENGINE_API_KEY, type EngineBridge, type StreamDecoder } from "../shared";
import { AutoAnswerPhone } from "./phone";

const bridge = (window as unknown as Record<string, EngineBridge>)[ENGINE_API_KEY];

async function main(): Promise<void> {
  const { config, testTone } = await bridge.init();
  const phone = new AutoAnswerPhone(
    config,
    {
      status: (s) => bridge.status(s),
      log: (level, message) => bridge.log(level, message),
    },
    { testTone, decoder: createDecoder() },
  );

  bridge.onStop(() => {
    phone.stop().finally(() => bridge.stopped());
  });

  bridge.onResume(() => phone.checkConnection("系統已喚醒"));

  phone.start();
}

/** Runs the decoder of the main process; an id tells its sessions apart. */
function createDecoder(): StreamDecoder {
  let lastId = 0;
  const sessions = new Map<number, Parameters<StreamDecoder["start"]>[0]>();
  bridge.onDecoderData((id, pcm) => sessions.get(id)?.data(pcm));
  bridge.onDecoderEnd((id, error) => {
    sessions.get(id)?.end(error);
    sessions.delete(id);
  });
  return {
    start(handlers) {
      const id = ++lastId;
      sessions.set(id, handlers);
      bridge.decoderStart(id);
      return () => {
        sessions.delete(id);
        bridge.decoderStop(id);
      };
    },
  };
}

main().catch((e) => bridge.log("error", `engine 啟動失敗：${e instanceof Error ? e.message : String(e)}`));
