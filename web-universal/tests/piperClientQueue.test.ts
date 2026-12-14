import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PiperLocalClient } from '../src/tts/piperClient';

interface WorkerMessage {
  type: string;
  requestId?: string;
  text?: string;
  voiceId?: string;
}

/** Worker falso: registra mensajes y deja emitir respuestas a mano. */
class FakeWorker {
  static instances: FakeWorker[] = [];

  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  messages: WorkerMessage[] = [];
  terminated = false;

  constructor() {
    FakeWorker.instances.push(this);
  }

  postMessage(message: WorkerMessage): void {
    this.messages.push(message);
  }

  terminate(): void {
    this.terminated = true;
  }

  emit(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent);
  }

  synthesizeMessages(): WorkerMessage[] {
    return this.messages.filter((m) => m.type === 'SYNTHESIZE');
  }

  emitResult(requestId: string, byte = 7): void {
    this.emit({
      type: 'SYNTHESIS_RESULT',
      requestId,
      wavBuffer: new Uint8Array([byte, byte, byte]).buffer,
      durationMs: 100,
      synthesisMs: 10,
    });
  }
}

describe('PiperLocalClient: cola de síntesis y cancelación', () => {
  let client: PiperLocalClient;

  beforeEach(() => {
    FakeWorker.instances = [];
    vi.stubGlobal('Worker', FakeWorker);
    client = new PiperLocalClient();
  });

  afterEach(() => {
    client.terminate();
    vi.unstubAllGlobals();
  });

  it('serializa: solo manda un SYNTHESIZE cada vez, en orden FIFO', async () => {
    const first = client.synthesizeChunk('Primero.', 'MALE');
    const second = client.synthesizeChunk('Segundo.', 'FEMALE');

    const worker = FakeWorker.instances[0];
    expect(worker.synthesizeMessages()).toHaveLength(1);
    expect(worker.synthesizeMessages()[0]).toMatchObject({ text: 'Primero.', voiceId: 'MALE' });

    worker.emitResult(worker.synthesizeMessages()[0].requestId as string, 1);
    await expect(first).resolves.toMatchObject({ durationMs: 100 });
    expect(Array.from((await first).wavBytes)).toEqual([1, 1, 1]);

    // El segundo solo se envía cuando el primero ha terminado.
    expect(worker.synthesizeMessages()).toHaveLength(2);
    expect(worker.synthesizeMessages()[1]).toMatchObject({ text: 'Segundo.', voiceId: 'FEMALE' });

    worker.emitResult(worker.synthesizeMessages()[1].requestId as string, 2);
    expect(Array.from((await second).wavBytes)).toEqual([2, 2, 2]);
  });

  it('abortar un trabajo en cola lo elimina y nunca llega al worker', async () => {
    const first = client.synthesizeChunk('Primero.', 'MALE');
    const controller = new AbortController();
    const queued = client.synthesizeChunk('En cola.', 'MALE', controller.signal);
    const third = client.synthesizeChunk('Tercero.', 'MALE');
    const queuedExpectation = expect(queued).rejects.toMatchObject({ name: 'AbortError' });

    controller.abort();
    await queuedExpectation;

    const worker = FakeWorker.instances[0];
    worker.emitResult(worker.synthesizeMessages()[0].requestId as string);
    await first;

    // Tras el primero va directamente el tercero; el abortado no se envió.
    expect(worker.synthesizeMessages().map((m) => m.text)).toEqual(['Primero.', 'Tercero.']);
    worker.emitResult(worker.synthesizeMessages()[1].requestId as string);
    await expect(third).resolves.toBeDefined();
  });

  it('abortar el trabajo en curso rechaza al llamante y el siguiente espera al worker', async () => {
    const controller = new AbortController();
    const running = client.synthesizeChunk('En curso.', 'MALE', controller.signal);
    const next = client.synthesizeChunk('Siguiente.', 'MALE');
    const runningExpectation = expect(running).rejects.toMatchObject({ name: 'AbortError' });

    controller.abort();
    await runningExpectation;

    const worker = FakeWorker.instances[0];
    // El siguiente NO se manda todavía: el worker sigue ocupado con el abortado.
    expect(worker.synthesizeMessages()).toHaveLength(1);

    // El resultado tardío del abortado se ignora y desbloquea la cola.
    worker.emitResult(worker.synthesizeMessages()[0].requestId as string, 9);
    expect(worker.synthesizeMessages()).toHaveLength(2);
    expect(worker.synthesizeMessages()[1]).toMatchObject({ text: 'Siguiente.' });

    worker.emitResult(worker.synthesizeMessages()[1].requestId as string, 3);
    expect(Array.from((await next).wavBytes)).toEqual([3, 3, 3]);
  });

  it('un signal ya abortado rechaza sin crear worker', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(client.synthesizeChunk('Nunca.', 'MALE', controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(FakeWorker.instances).toHaveLength(0);
  });

  it('un ERROR del fragmento rechaza ese trabajo y la cola sigue', async () => {
    const first = client.synthesizeChunk('Falla.', 'MALE');
    const second = client.synthesizeChunk('Después.', 'MALE');
    const firstExpectation = expect(first).rejects.toThrow('fallo de síntesis');

    const worker = FakeWorker.instances[0];
    worker.emit({
      type: 'ERROR',
      requestId: worker.synthesizeMessages()[0].requestId,
      message: 'fallo de síntesis',
    });
    await firstExpectation;

    expect(worker.synthesizeMessages()).toHaveLength(2);
    worker.emitResult(worker.synthesizeMessages()[1].requestId as string);
    await expect(second).resolves.toBeDefined();
  });

  it('warmup/checkCache y un ERROR sin requestId no rompen la cola', async () => {
    const running = client.synthesizeChunk('En curso.', 'MALE');
    const queued = client.synthesizeChunk('En cola.', 'MALE');

    await client.warmup();
    await client.checkCache();

    const worker = FakeWorker.instances[0];
    expect(worker.messages.map((m) => m.type)).toEqual(['SYNTHESIZE', 'WARMUP', 'CHECK_CACHE']);

    // Fallo de warmup/inicialización: no debe rechazar la síntesis en curso.
    worker.emit({ type: 'ERROR', message: 'fallo de warmup' });
    worker.emitResult(worker.synthesizeMessages()[0].requestId as string);
    await expect(running).resolves.toBeDefined();

    expect(worker.synthesizeMessages()).toHaveLength(2);
    worker.emitResult(worker.synthesizeMessages()[1].requestId as string);
    await expect(queued).resolves.toBeDefined();
  });

  it('terminate rechaza en curso y en cola, y mata el worker', async () => {
    const running = client.synthesizeChunk('En curso.', 'MALE');
    const queued = client.synthesizeChunk('En cola.', 'MALE');
    const runningExpectation = expect(running).rejects.toThrow('Síntesis cancelada');
    const queuedExpectation = expect(queued).rejects.toThrow('Síntesis cancelada');

    client.terminate();
    await runningExpectation;
    await queuedExpectation;
    expect(FakeWorker.instances[0].terminated).toBe(true);
  });
});
