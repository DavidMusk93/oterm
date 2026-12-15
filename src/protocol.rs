use bytes::{Buf, BufMut, Bytes, BytesMut};
use serde::{Deserialize, Serialize};

// Client -> Server opcodes
pub const OP_INPUT: u8 = 0x01;
pub const OP_RESIZE: u8 = 0x02;
pub const OP_ACK: u8 = 0x03;
pub const OP_PING: u8 = 0x04;
pub const OP_ATTACH: u8 = 0x05;
pub const OP_ACTIVITY: u8 = 0x06;
pub const OP_COMPLETE_REQ: u8 = 0x07;
pub const OP_CMD_RECORD: u8 = 0x08;
/// Client -> server: "the human is operating THIS device" — this connection
/// claims the session's grid baseline (the active-window policy).
pub const OP_ACTIVATE: u8 = 0x09;

// Server -> Client opcodes
pub const OP_OUTPUT: u8 = 0x11;
pub const OP_SNAPSHOT: u8 = 0x12;
pub const OP_PONG: u8 = 0x13;
pub const OP_SESSION: u8 = 0x14;
pub const OP_AUTH_LOCK: u8 = 0x15;
pub const OP_ERROR: u8 = 0x16;
pub const OP_COMPLETE_RES: u8 = 0x17;
pub const OP_CONTEXT: u8 = 0x18;
pub const OP_BLOCK_SYNC: u8 = 0x19;
pub const OP_BLOCK_EVENT: u8 = 0x1A;
pub const OP_COMPLETE_INDEX: u8 = 0x1B;
/// Server->client: this connection renders for its own grid (mirror mode).
/// Sent once, right after the attach reply, before the first frame.
pub const OP_RENDER: u8 = 0x1C;

pub const SNAPSHOT_FLAG_FULL_RESET: u8 = 0x01;

#[derive(Debug, Clone, Deserialize)]
pub struct AttachPayload {
    pub session_id: String,
    #[serde(default)]
    pub last_seq: u64,
    #[serde(default = "default_cols")]
    pub cols: u16,
    #[serde(default = "default_rows")]
    pub rows: u16,
    /// Ask the server to re-render the pane at `cols x rows` for this client
    /// instead of streaming the pane's own byte stream (see `render.rs`).
    /// Requested by a device whose screen cannot show the pane's grid.
    #[serde(default)]
    pub render: Option<bool>,
    /// Monotonic client-side attach counter, echoed in `OP_RENDER` so a late
    /// answer to a superseded attach cannot flip the current render mode.
    #[serde(default)]
    pub nonce: u32,
}

/// Payload of `OP_RENDER`: whether this connection is in mirror mode, and the
/// grid the server is rendering for.
#[derive(Debug, Clone, Serialize)]
pub struct RenderModePayload {
    pub enabled: bool,
    pub cols: u16,
    pub rows: u16,
    /// Echo of `AttachPayload::nonce`.
    pub nonce: u32,
}

fn default_cols() -> u16 {
    80
}

fn default_rows() -> u16 {
    24
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionInfo {
    pub id: String,
    pub name: String,
    /// Monotonic revision of this session's name, bumped on every accepted
    /// rename. Clients keep the highest revision they have seen and never let an
    /// older one move the name backwards. Wall-clock based (see `commit_name`) so
    /// it stays comparable across a server restart.
    pub name_rev: u64,
    pub cols: u16,
    pub rows: u16,
    pub alive: bool,
    pub exit_code: Option<i32>,
    pub created_at_ms: u64,
    pub clients: usize,
    pub end_seq: u64,
    /// Id of the connection that currently owns the session grid: the device
    /// the human is operating (focus / recent input). 0 = nobody declared yet.
    #[serde(default)]
    pub active_client: u64,
    /// Personalized per connection by the server: true only in the copy sent
    /// to the active connection. Omitted when false (broadcasts, HTTP lists),
    /// so it never leaks one viewer's identity into another viewer's view.
    #[serde(default, skip_serializing_if = "is_false")]
    pub active: bool,
}

fn is_false(b: &bool) -> bool {
    !*b
}

#[derive(Debug, Clone, Serialize)]
pub struct AuthLockPayload {
    pub reason: String,
    pub ttl: u32,
}

#[derive(Debug, Clone, Serialize)]
pub struct ErrorPayload {
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ContextPayload {
    pub cwd: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub git_branch: Option<String>,
    pub fg_command: String,
    pub alt_screen: bool,
    pub echo_enabled: bool,
    /// Pane app requested mouse reporting: wheel input forwards to the app
    /// (tmux does not consume it as copy-mode scrolling).
    #[serde(default)]
    pub mouse_active: bool,
    /// Pane is in tmux copy-mode: wheel reports scroll the copy-mode
    /// snapshot (5 lines/report), not the app.
    #[serde(default)]
    pub in_copy_mode: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CompleteReqPayload {
    pub seq: u32,
    pub line: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CmdRecordPayload {
    pub cmd: String,
}

#[derive(Debug)]
pub enum ClientFrame {
    Input(Bytes),
    Resize { cols: u16, rows: u16 },
    Ack { seq: u64 },
    Ping { client_ts_ms: u64 },
    Attach(AttachPayload),
    Activity,
    Activate,
    CompleteReq(CompleteReqPayload),
    CmdRecord(CmdRecordPayload),
}

pub fn decode_client_frame(mut data: Bytes) -> Result<ClientFrame, String> {
    if data.is_empty() {
        return Err("empty binary frame".into());
    }
    let op = data.get_u8();
    match op {
        OP_INPUT => Ok(ClientFrame::Input(data)),
        OP_RESIZE => {
            if data.len() < 4 {
                return Err("resize frame too short".into());
            }
            let cols = data.get_u16().clamp(2, 1000);
            let rows = data.get_u16().clamp(1, 500);
            Ok(ClientFrame::Resize { cols, rows })
        }
        OP_ACK => {
            if data.len() < 8 {
                return Err("ack frame too short".into());
            }
            Ok(ClientFrame::Ack {
                seq: data.get_u64(),
            })
        }
        OP_PING => {
            if data.len() < 8 {
                return Err("ping frame too short".into());
            }
            Ok(ClientFrame::Ping {
                client_ts_ms: data.get_u64(),
            })
        }
        OP_ATTACH => {
            let payload: AttachPayload =
                serde_json::from_slice(&data).map_err(|e| format!("invalid attach json: {e}"))?;
            Ok(ClientFrame::Attach(payload))
        }
        OP_ACTIVITY => Ok(ClientFrame::Activity),
        OP_ACTIVATE => Ok(ClientFrame::Activate),
        OP_COMPLETE_REQ => {
            let payload: CompleteReqPayload = serde_json::from_slice(&data)
                .map_err(|e| format!("invalid complete_req json: {e}"))?;
            Ok(ClientFrame::CompleteReq(payload))
        }
        OP_CMD_RECORD => {
            let payload: CmdRecordPayload = serde_json::from_slice(&data)
                .map_err(|e| format!("invalid cmd_record json: {e}"))?;
            Ok(ClientFrame::CmdRecord(payload))
        }
        other => Err(format!("unknown client opcode 0x{other:02x}")),
    }
}

pub fn encode_output(end_seq: u64, payload: &[u8]) -> Bytes {
    let mut buf = BytesMut::with_capacity(1 + 8 + payload.len());
    buf.put_u8(OP_OUTPUT);
    buf.put_u64(end_seq);
    buf.extend_from_slice(payload);
    buf.freeze()
}

pub fn encode_snapshot(end_seq: u64, full_reset: bool, payload: &[u8]) -> Bytes {
    let mut buf = BytesMut::with_capacity(1 + 8 + 1 + payload.len());
    buf.put_u8(OP_SNAPSHOT);
    buf.put_u64(end_seq);
    buf.put_u8(if full_reset { SNAPSHOT_FLAG_FULL_RESET } else { 0 });
    buf.extend_from_slice(payload);
    buf.freeze()
}

pub fn encode_pong(client_ts_ms: u64, auth_ttl_secs: u32) -> Bytes {
    let mut buf = BytesMut::with_capacity(1 + 8 + 4);
    buf.put_u8(OP_PONG);
    buf.put_u64(client_ts_ms);
    buf.put_u32(auth_ttl_secs);
    buf.freeze()
}

pub fn encode_json_frame<T: Serialize>(op: u8, payload: &T) -> Bytes {
    let json = serde_json::to_vec(payload).unwrap_or_default();
    let mut buf = BytesMut::with_capacity(1 + json.len());
    buf.put_u8(op);
    buf.extend_from_slice(&json);
    buf.freeze()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decode_resize_and_ack() {
        let mut r = BytesMut::new();
        r.put_u8(OP_RESIZE);
        r.put_u16(120);
        r.put_u16(40);
        match decode_client_frame(r.freeze()).unwrap() {
            ClientFrame::Resize { cols, rows } => {
                assert_eq!((cols, rows), (120, 40));
            }
            _ => panic!("wrong variant"),
        }

        let mut a = BytesMut::new();
        a.put_u8(OP_ACK);
        a.put_u64(987654321);
        match decode_client_frame(a.freeze()).unwrap() {
            ClientFrame::Ack { seq } => assert_eq!(seq, 987654321),
            _ => panic!("wrong variant"),
        }

        let act = Bytes::from_static(&[OP_ACTIVITY]);
        assert!(matches!(
            decode_client_frame(act).unwrap(),
            ClientFrame::Activity
        ));

        let claim = Bytes::from_static(&[OP_ACTIVATE]);
        assert!(matches!(
            decode_client_frame(claim).unwrap(),
            ClientFrame::Activate
        ));
    }

    #[test]
    fn session_info_personalizes_active_flag() {
        let info = SessionInfo {
            id: "s1".into(),
            name: "web".into(),
            name_rev: 1,
            cols: 120,
            rows: 40,
            alive: true,
            exit_code: None,
            created_at_ms: 1,
            clients: 2,
            end_seq: 9,
            active_client: 7,
            active: false,
        };
        // Broadcast shape: no `active` key unless this copy is for the owner.
        let passive = serde_json::to_value(&info).unwrap();
        assert!(passive.get("active").is_none());
        assert_eq!(passive["active_client"], 7);
        let mut mine = info.clone();
        mine.active = true;
        let owned = serde_json::to_value(&mine).unwrap();
        assert_eq!(owned["active"], true);
    }

    #[test]
    fn encode_output_header() {
        let frame = encode_output(42, b"abc");
        assert_eq!(frame[0], OP_OUTPUT);
        assert_eq!(u64::from_be_bytes(frame[1..9].try_into().unwrap()), 42);
        assert_eq!(&frame[9..], b"abc");
    }
}
