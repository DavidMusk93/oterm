// Binary WebSocket wire protocol v1 (mirrors src/protocol.rs)

export const OP_INPUT = 0x01;
export const OP_RESIZE = 0x02;
export const OP_ACK = 0x03;
export const OP_PING = 0x04;
export const OP_ATTACH = 0x05;
export const OP_ACTIVITY = 0x06;
export const OP_COMPLETE_REQ = 0x07;
export const OP_CMD_RECORD = 0x08;
/** "The human is operating THIS device": claims the session's grid baseline. */
export const OP_ACTIVATE = 0x09;

export const OP_OUTPUT = 0x11;
export const OP_SNAPSHOT = 0x12;
export const OP_PONG = 0x13;
export const OP_SESSION = 0x14;
export const OP_AUTH_LOCK = 0x15;
export const OP_ERROR = 0x16;
export const OP_COMPLETE_RES = 0x17;
export const OP_CONTEXT = 0x18;
export const OP_BLOCK_SYNC = 0x19;
export const OP_BLOCK_EVENT = 0x1A;
export const OP_COMPLETE_INDEX = 0x1B;
/** This connection is rendered at its own grid (mirror mode). */
export const OP_RENDER = 0x1C;

export const SNAPSHOT_FLAG_FULL_RESET = 0x01;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export interface SessionInfo {
  id: string;
  name: string;
  /** Server-side metadata revision (bumped by every accepted rename). */
  name_rev?: number;
  cols: number;
  rows: number;
  alive: boolean;
  exit_code: number | null;
  created_at_ms: number;
  clients: number;
  end_seq: number;
  /** Connection id of the device that owns the grid ("active window"). 0 = none. */
  active_client?: number;
  /** Personalized by the server: true only in the copy sent to the owner. */
  active?: boolean;
}

export interface CompletionItem {
  label: string;
  insert_text: string;
  replace_len: number;
  ghost_suffix?: string;
  kind: "history" | "dir" | "file" | "git" | "cmd" | "flag";
  detail?: string;
}

export interface ContextInfo {
  cwd: string;
  git_branch?: string;
  fg_command: string;
  alt_screen: boolean;
  echo_enabled?: boolean;
  /** Pane app requested mouse reporting: wheel forwards to the app. */
  mouse_active?: boolean;
  in_copy_mode?: boolean;
}

export interface WarpBlock {
  id: number;
  command: string;
  cwd: string;
  git_branch?: string;
  started_at_ms: number;
  finished_at_ms?: number;
  exit_code?: number;
  output: string;
  truncated: boolean;
}

export interface BlockSyncPayload {
  session_id: string;
  osc133_active: boolean;
  cwd: string;
  blocks: WarpBlock[];
}

export type BlockEvent =
  | { kind: "prompt_ready"; cwd: string }
  | { kind: "block_start"; block: WarpBlock }
  | { kind: "block_append"; id: number; chunk: string; truncated: boolean }
  | { kind: "block_finish"; id: number; exit_code: number; finished_at_ms: number }
  | { kind: "tui_detected"; id: number };

export interface CompleteIndexPayload {
  cwd: string;
  entries: Array<[string, boolean]>;
  git_refs: string[];
  history: string[];
}

export interface RenderModePayload {
  enabled: boolean;
  cols: number;
  rows: number;
  /** Echo of the attach nonce that asked (stale replies are ignored). */
  nonce?: number;
}

export type ServerFrame =
  | { type: "output"; endSeq: bigint; data: Uint8Array }
  | { type: "snapshot"; endSeq: bigint; fullReset: boolean; data: Uint8Array }
  | { type: "pong"; clientTsMs: bigint; authTtlSecs: number }
  | { type: "session"; info: SessionInfo }
  | { type: "auth_lock"; reason: string; ttl: number }
  | { type: "error"; code: string; message: string }
  | { type: "complete_res"; seq: number; items: CompletionItem[] }
  | { type: "complete_index"; payload: CompleteIndexPayload }
  | { type: "context"; info: ContextInfo }
  | { type: "block_sync"; payload: BlockSyncPayload }
  | { type: "block_event"; event: BlockEvent }
  | { type: "render"; payload: RenderModePayload };

export function encodeInput(strOrBytes: string | Uint8Array): Uint8Array {
  const payload = typeof strOrBytes === "string" ? textEncoder.encode(strOrBytes) : strOrBytes;
  const out = new Uint8Array(1 + payload.length);
  out[0] = OP_INPUT;
  out.set(payload, 1);
  return out;
}

export function encodeResize(cols: number, rows: number): Uint8Array {
  const buf = new ArrayBuffer(5);
  const view = new DataView(buf);
  view.setUint8(0, OP_RESIZE);
  view.setUint16(1, cols, false);
  view.setUint16(3, rows, false);
  return new Uint8Array(buf);
}

export function encodeAck(seq: bigint): Uint8Array {
  const buf = new ArrayBuffer(9);
  const view = new DataView(buf);
  view.setUint8(0, OP_ACK);
  view.setBigUint64(1, seq, false);
  return new Uint8Array(buf);
}

export function encodePing(clientTsMs: bigint): Uint8Array {
  const buf = new ArrayBuffer(9);
  const view = new DataView(buf);
  view.setUint8(0, OP_PING);
  view.setBigUint64(1, clientTsMs, false);
  return new Uint8Array(buf);
}

export function encodeActivity(): Uint8Array {
  return new Uint8Array([OP_ACTIVITY]);
}

export function encodeActivate(): Uint8Array {
  return new Uint8Array([OP_ACTIVATE]);
}

export function encodeCompleteReq(seq: number, line: string): Uint8Array {
  const payload = textEncoder.encode(JSON.stringify({ seq, line }));
  const out = new Uint8Array(1 + payload.length);
  out[0] = OP_COMPLETE_REQ;
  out.set(payload, 1);
  return out;
}

export function encodeCmdRecord(cmd: string): Uint8Array {
  const payload = textEncoder.encode(JSON.stringify({ cmd }));
  const out = new Uint8Array(1 + payload.length);
  out[0] = OP_CMD_RECORD;
  out.set(payload, 1);
  return out;
}

export function encodeAttach(
  sessionId: string,
  lastSeq: bigint,
  cols: number,
  rows: number,
  /**
   * Ask the server to re-render the pane at `cols x rows` for this client
   * instead of streaming bytes authored for the pane's grid. Used when this
   * screen cannot show that grid (see README: per-client rendering).
   */
  render?: boolean,
  /** Attach counter, echoed by the server so superseded replies are ignored. */
  nonce = 0
): Uint8Array {
  const json = JSON.stringify({
    session_id: sessionId,
    last_seq: Number(lastSeq),
    cols,
    rows,
    ...(render === undefined ? {} : { render }),
    nonce,
  });
  const payload = textEncoder.encode(json);
  const out = new Uint8Array(1 + payload.length);
  out[0] = OP_ATTACH;
  out.set(payload, 1);
  return out;
}

export function decodeServerFrame(buffer: ArrayBuffer): ServerFrame | null {
  const bytes = new Uint8Array(buffer);
  if (bytes.length === 0) return null;
  const view = new DataView(buffer);
  const op = view.getUint8(0);

  switch (op) {
    case OP_OUTPUT: {
      if (bytes.length < 9) return null;
      const endSeq = view.getBigUint64(1, false);
      return { type: "output", endSeq, data: bytes.subarray(9) };
    }
    case OP_SNAPSHOT: {
      if (bytes.length < 10) return null;
      const endSeq = view.getBigUint64(1, false);
      const flags = view.getUint8(9);
      return {
        type: "snapshot",
        endSeq,
        fullReset: (flags & SNAPSHOT_FLAG_FULL_RESET) !== 0,
        data: bytes.subarray(10),
      };
    }
    case OP_PONG: {
      if (bytes.length < 13) return null;
      const clientTsMs = view.getBigUint64(1, false);
      const authTtlSecs = view.getUint32(9, false);
      return { type: "pong", clientTsMs, authTtlSecs };
    }
    case OP_SESSION: {
      const info = JSON.parse(textDecoder.decode(bytes.subarray(1))) as SessionInfo;
      return { type: "session", info };
    }
    case OP_AUTH_LOCK: {
      const obj = JSON.parse(textDecoder.decode(bytes.subarray(1))) as {
        reason: string;
        ttl: number;
      };
      return { type: "auth_lock", reason: obj.reason, ttl: obj.ttl };
    }
    case OP_ERROR: {
      const obj = JSON.parse(textDecoder.decode(bytes.subarray(1))) as {
        code: string;
        message: string;
      };
      return { type: "error", code: obj.code, message: obj.message };
    }
    case OP_COMPLETE_RES: {
      const obj = JSON.parse(textDecoder.decode(bytes.subarray(1))) as {
        seq: number;
        items: CompletionItem[];
      };
      return { type: "complete_res", seq: obj.seq, items: obj.items || [] };
    }
    case OP_CONTEXT: {
      const info = JSON.parse(textDecoder.decode(bytes.subarray(1))) as ContextInfo;
      return { type: "context", info };
    }
    case OP_BLOCK_SYNC: {
      const payload = JSON.parse(textDecoder.decode(bytes.subarray(1))) as BlockSyncPayload;
      return { type: "block_sync", payload };
    }
    case OP_BLOCK_EVENT: {
      const event = JSON.parse(textDecoder.decode(bytes.subarray(1))) as BlockEvent;
      return { type: "block_event", event };
    }
    case OP_RENDER: {
      const payload = JSON.parse(textDecoder.decode(bytes.subarray(1))) as RenderModePayload;
      return { type: "render", payload };
    }
    case OP_COMPLETE_INDEX: {
      const payload = JSON.parse(textDecoder.decode(bytes.subarray(1))) as CompleteIndexPayload;
      return { type: "complete_index", payload };
    }
    default:
      return null;
  }
}
