import { analyzeContent } from "./reshape";

interface AnalyzeRequest {
  id: number;
  raw: string;
  command: string;
}

self.onmessage = (ev: MessageEvent<AnalyzeRequest>) => {
  const { id, raw, command } = ev.data;
  try {
    const analysis = analyzeContent(raw, command);
    (self as unknown as Worker).postMessage({ id, analysis });
  } catch {
    (self as unknown as Worker).postMessage({ id, analysis: null });
  }
};
