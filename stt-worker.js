/* 음성 텍스트 변환 작업자: 녹음을 기기 안에서 Whisper 모델로 텍스트로 바꿉니다.
   녹음 데이터는 이 기기 밖으로 보내지 않습니다. 모델 파일만 처음 한 번 Hugging Face에서 내려받아 기기에 보관합니다. */
// 라이브러리 본체는 Hugging Face가 공식 배포하는 jsDelivr 주소에서 원본 그대로 불러옵니다.
// 한 번 받으면 앱의 서비스 워커가 기기에 보관하므로 그 뒤에는 인터넷 없이도 씁니다.
import { pipeline, env } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.min.js';

env.allowLocalModels = false;
env.useBrowserCache = true;
env.useWasmCache = false; // 런타임 파일은 앱의 서비스 워커가 보관합니다.
const base = new URL('./vendor/', import.meta.url).href;
env.backends.onnx.wasm.wasmPaths = {
  mjs: base + 'ort-wasm-simd-threaded.asyncify.mjs',
  wasm: base + 'ort-wasm-simd-threaded.asyncify.wasm'
};

const MODELS = {
  small: {
    id: 'onnx-community/whisper-small',
    gpu: { encoder_model: 'q4', decoder_model_merged: 'q4' },
    cpu: { encoder_model: 'q8', decoder_model_merged: 'q8' }
  },
  turbo: {
    id: 'onnx-community/whisper-large-v3-turbo',
    gpu: { encoder_model: 'q4f16', decoder_model_merged: 'q4f16' },
    gpu32: { encoder_model: 'q4', decoder_model_merged: 'q4' },
    cpu: null
  }
};

let asr = null;
let current = null;

function progress(p) {
  if (p && (p.status === 'progress' || p.status === 'download' || p.status === 'done' || p.status === 'initiate')) {
    self.postMessage({ type: 'progress', status: p.status, file: p.file, loaded: p.loaded, total: p.total });
  }
}
function make(M, device, dtype) {
  return pipeline('automatic-speech-recognition', M.id, { device, dtype, progress_callback: progress });
}

self.onmessage = async e => {
  const { id, type } = e.data;
  try {
    if (type === 'load') {
      const { key, gpu, f16 } = e.data;
      if (!MODELS[key]) throw new Error('알 수 없는 모델입니다.');
      if (current && current.key === key && asr) { self.postMessage({ id, type: 'done', device: current.device, key }); return; }
      if (asr && asr.dispose) { try { await asr.dispose(); } catch (_) {} }
      asr = null; current = null;
      // 고른 모델이 이 기기에서 돌지 않으면 표준 모델(GPU), 표준 모델(CPU) 순서로 바꿔 봅니다.
      const plan = [];
      if (gpu) plan.push([key, 'webgpu', (f16 || !MODELS[key].gpu32) ? MODELS[key].gpu : MODELS[key].gpu32]);
      if (MODELS[key].cpu) plan.push([key, 'wasm', MODELS[key].cpu]);
      if (key !== 'small') { if (gpu) plan.push(['small', 'webgpu', MODELS.small.gpu]); plan.push(['small', 'wasm', MODELS.small.cpu]); }
      let lastErr = null;
      for (const [k, device, dtype] of plan) {
        try { asr = await make(MODELS[k], device, dtype); current = { key: k, device }; break; }
        catch (err) { lastErr = err; asr = null; }
      }
      if (!asr) throw lastErr || new Error('음성 인식 모델을 불러오지 못했습니다.');
      self.postMessage({ id, type: 'done', device: current.device, key: current.key });
    } else if (type === 'run') {
      if (!asr) throw new Error('음성 인식 모델을 아직 불러오지 않았습니다.');
      const out = await asr(e.data.audio, { language: 'korean', task: 'transcribe' });
      const text = Array.isArray(out) ? out.map(o => o.text).join(' ') : (out && out.text) || '';
      self.postMessage({ id, type: 'done', text });
    }
  } catch (err) {
    self.postMessage({ id, type: 'error', message: String((err && err.message) || err) });
  }
};
