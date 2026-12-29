//! The four speech services that need request headers or a signed connection.
use super::{Login, Provider, header};
use crate::{Error, Result};
use base64::{Engine, prelude::BASE64_STANDARD};
use hmac::{Hmac, KeyInit, Mac};
use percent_encoding::{NON_ALPHANUMERIC, utf8_percent_encode};
use reqwest::header::HeaderName;
use serde_json::{Value, json};
use time::OffsetDateTime;
use tokio_websockets::{ClientBuilder, Limits, Message};

pub(super) fn failed() -> Error {
    Error::new("voiceFailed", "speech recognition failed")
}

fn denied() -> Error {
    Error::new("badKey", "speech credentials rejected")
}

fn sign(secret: &str, data: &str) -> Result<String> {
    let mut mac = Hmac::<sha1::Sha1>::new_from_slice(secret.as_bytes()).map_err(|_| denied())?;
    mac.update(data.as_bytes());
    let signature = BASE64_STANDARD.encode(mac.finalize().into_bytes());
    Ok(utf8_percent_encode(&signature, NON_ALPHANUMERIC).to_string())
}

fn signed_url(provider: Provider, key: &str, id: &str, now: OffsetDateTime) -> Result<String> {
    let Login { app, access, secret } = serde_json::from_str(key).map_err(|_| denied())?;
    // The two services sign different strings. Keep the parameters in byte order.
    let (address, signature) = if provider == Provider::Tencent {
        let timestamp = now.unix_timestamp();
        let nonce = u32::from_str_radix(id.get(..8).ok_or_else(failed)?, 16)
            .map_err(|_| failed())?
            .max(1);
        let address = format!(
            "asr.cloud.tencent.com/asr/v2/{app}?engine_model_type=16k_zh_en&expired={}&needvad=1&nonce={nonce}&secretid={access}&timestamp={timestamp}&voice_format=1&voice_id={id}",
            timestamp + 180
        );
        let signature = sign(&secret, &address)?;
        (address, signature)
    } else {
        let utc = now
            .format(time::macros::format_description!(
                "[year]-[month]-[day]T[hour]%3A[minute]%3A[second]%2B0000"
            ))
            .map_err(|_| failed())?;
        let query = format!(
            "accessKeyId={access}&appId={app}&audio_encode=pcm_s16le&lang=autodialect&samplerate=16000&utc={utc}&uuid={id}"
        );
        let signature = sign(&secret, &query)?;
        (
            format!("office-api-ast-dx.iflyaisol.com/ast/communicate/v1?{query}"),
            signature,
        )
    };
    Ok(format!("wss://{address}&signature={signature}"))
}

pub(super) fn request(provider: Provider, key: &str, id: &str) -> Result<ClientBuilder<'static>> {
    let mut client = ClientBuilder::new().limits(Limits::default().max_payload_len(Some(256_000)));
    let mut headers = Vec::new();
    let auth;
    let url = match provider {
        Provider::Doubao => {
            headers.extend([
                ("x-api-key", key),
                ("x-api-resource-id", "volc.seedasr.sauc.duration"),
                ("x-api-request-id", id),
                ("x-api-sequence", "-1"),
            ]);
            "wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async".to_owned()
        }
        Provider::Aliyun => {
            auth = format!("Bearer {key}");
            headers.push(("authorization", auth.as_str()));
            "wss://dashscope.aliyuncs.com/api-ws/v1/inference".to_owned()
        }
        Provider::Tencent | Provider::Iflytek => signed_url(provider, key, id, OffsetDateTime::now_utc())?,
        _ => return Err(Error::new("badRequest", "this service needs a speech token")),
    };
    for (name, value) in headers {
        client = client
            .add_header(HeaderName::from_static(name), header(value)?)
            .map_err(|_| failed())?;
    }
    client.uri(&url).map_err(|_| failed())
}

// Doubao v1 uses a four-byte header and a big-endian size. Request uncompressed replies.
fn packet(kind: u8, payload: &[u8]) -> Message {
    let mut bytes = vec![0x11, kind, if kind == 0x10 { 0x10 } else { 0 }, 0];
    bytes.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    bytes.extend_from_slice(payload);
    Message::binary(bytes)
}

fn doubao(bytes: &[u8]) -> Result<(Value, bool)> {
    let [0x11, flags, 0x10, _, rest @ ..] = bytes else {
        return Err(failed());
    };
    if !matches!(flags, 0x90..=0x93) {
        return Err(failed());
    }
    // The server can include a four-byte sequence number before the size.
    let offset = if flags & 1 == 1 { 4 } else { 0 };
    let size = rest
        .get(offset..offset + 4)
        .and_then(|s| s.try_into().ok())
        .ok_or_else(failed)?;
    let payload = &rest[offset + 4..];
    if u32::from_be_bytes(size) as usize != payload.len() {
        return Err(failed());
    }
    Ok((serde_json::from_slice(payload).map_err(|_| failed())?, flags & 2 != 0))
}

pub(super) struct Protocol {
    pub provider: Provider,
    pub id: String,
    pub stable: String,
}

impl Protocol {
    pub fn first(&self) -> Option<Message> {
        match self.provider {
            Provider::Doubao => {
                let data = json!({
                    "user": {"uid": self.id},
                    "audio":{"format":"pcm","codec":"raw","rate":16000,"bits":16,"channel":1},
                    "request":{"model_name":"bigmodel","enable_itn":true,"enable_punc":true,"result_type":"full"}
                });
                Some(packet(0x10, data.to_string().as_bytes()))
            }
            Provider::Aliyun => Some(Message::text(
                json!({
                    "header":{"action":"run-task","task_id":self.id,"streaming":"duplex"},
                    "payload":{"task_group":"audio","task":"asr","function":"recognition","model":"fun-asr-realtime",
                        "parameters":{"format":"pcm","sample_rate":16000},"input":{}}
                })
                .to_string(),
            )),
            _ => None,
        }
    }

    pub fn ready(&mut self, message: &Message) -> Result<()> {
        let data = parse(message)?;
        match self.provider {
            Provider::Aliyun if data["header"]["event"] == "task-started" => Ok(()),
            Provider::Tencent if data["code"] == 0 => Ok(()),
            Provider::Iflytek if data["data"]["action"] == "started" => {
                let id = data["data"]["sessionId"]
                    .as_str()
                    .filter(|s| !s.is_empty() && s.len() <= 256)
                    .ok_or_else(failed)?;
                self.id = id.into();
                Ok(())
            }
            _ => Err(denied()),
        }
    }

    pub fn audio(&self, bytes: Vec<u8>, last: bool) -> Message {
        if self.provider == Provider::Doubao {
            packet(if last { 0x22 } else { 0x20 }, &bytes)
        } else {
            Message::binary(bytes)
        }
    }

    pub fn end(&self) -> Option<Message> {
        let data = match self.provider {
            Provider::Aliyun => {
                json!({"header":{"action":"finish-task","task_id":self.id,"streaming":"duplex"},"payload":{"input":{}}})
            }
            Provider::Tencent => json!({"type":"end"}),
            Provider::Iflytek => json!({"end":true,"sessionId":self.id}),
            _ => return None,
        };
        Some(Message::text(data.to_string()))
    }

    // Return the full text to display. A temporary sentence replaces the previous one.
    pub fn receive(&mut self, message: &Message) -> Result<(String, bool)> {
        if self.provider == Provider::Doubao {
            let (data, done) = doubao(message.as_payload())?;
            // The API lists a result array. The single-channel example uses one object.
            let result = &data["result"];
            let result = if result.is_array() { &result[0] } else { result };
            let text = match &result["text"] {
                Value::Null => String::new(),
                Value::String(value) => value.clone(),
                _ => return Err(failed()),
            };
            return Ok((text, done));
        }
        let data = parse(message)?;
        let (text, confirmed, done) = match self.provider {
            Provider::Aliyun => match data["header"]["event"].as_str() {
                Some("task-finished") => (String::new(), true, true),
                Some("result-generated") => {
                    let sentence = &data["payload"]["output"]["sentence"];
                    let text = sentence["text"].as_str().unwrap_or_default();
                    (text.to_owned(), sentence["sentence_end"] == true, false)
                }
                _ => return Err(failed()),
            },
            Provider::Tencent if data["code"] == 0 => {
                let result = &data["result"];
                let text = result["voice_text_str"].as_str().unwrap_or_default();
                (text.to_owned(), result["slice_type"] == 2, data["final"] == 1)
            }
            Provider::Iflytek if data["res_type"] == "asr" => {
                let st = &data["data"]["cn"]["st"];
                let mut text = String::new();
                for item in st["rt"].as_array().into_iter().flatten() {
                    for word in item["ws"].as_array().into_iter().flatten() {
                        text.push_str(word["cw"][0]["w"].as_str().ok_or_else(failed)?);
                    }
                }
                (text, st["type"] == "0" || st["type"] == 0, data["data"]["ls"] == true)
            }
            _ => return Err(failed()),
        };
        let full = self.stable.clone() + &text;
        if confirmed {
            self.stable.push_str(&text);
        }
        Ok((full, done))
    }
}

fn parse(message: &Message) -> Result<Value> {
    serde_json::from_slice(message.as_payload()).map_err(|_| failed())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn voice_signs_the_required_fields_in_order() {
        // Independent reference values from Python hmac and urllib.parse with synthetic credentials.
        let now = OffsetDateTime::from_unix_timestamp(1_798_513_205).unwrap();
        let id = "abcd1234abcd1234abcd1234abcd1234";
        let key = r#"{"app":"123456","access":"demoId","secret":"example-secret"}"#;
        let tencent = signed_url(Provider::Tencent, key, id, now).unwrap();
        assert!(tencent.starts_with("wss://asr.cloud.tencent.com/asr/v2/123456?"));
        assert!(tencent.ends_with("&signature=24uaEe6kXFk3RJ6kz7nxzrHzHOY%3D"));
        let iflytek = signed_url(Provider::Iflytek, key, id, now).unwrap();
        assert!(iflytek.starts_with("wss://office-api-ast-dx.iflyaisol.com/ast/communicate/v1?"));
        assert!(iflytek.ends_with("&signature=F3KQLUrwnlWDDN%2Fxf0DNxD3l1y4%3D"));
        assert!(!tencent.contains("example-secret") && !iflytek.contains("example-secret"));
    }

    #[test]
    fn voice_accepts_doubao_acknowledgements_and_both_result_shapes() {
        let mut protocol = Protocol {
            provider: Provider::Doubao,
            id: String::new(),
            stable: String::new(),
        };
        for (data, expected) in [
            (json!({"result":{"additions":{}}}), ""),
            (json!({"result":[{"text":"一段话"}]}), "一段话"),
            (json!({"result":{"text":"一段话。"}}), "一段话。"),
        ] {
            let payload = data.to_string();
            let mut bytes = vec![0x11, 0x90, 0x10, 0];
            bytes.extend_from_slice(&(payload.len() as u32).to_be_bytes());
            bytes.extend_from_slice(payload.as_bytes());
            let result = protocol.receive(&Message::binary(bytes)).unwrap();
            assert_eq!(result, (expected.to_owned(), false));
        }
    }

    #[test]
    fn voice_uses_the_sentence_flag_to_keep_only_confirmed_words() {
        let mut protocol = Protocol {
            provider: Provider::Aliyun,
            id: String::new(),
            stable: String::new(),
        };
        for (text, last, expected) in [
            ("用语", false, "用语"),
            ("用语音", true, "用语音"),
            ("提问", true, "用语音提问"),
        ] {
            let message = json!({"header":{"event":"result-generated"},"payload":{"output":{
                "sentence":{"text":text,"sentence_end":last,"end_time":100}
            }}});
            let result = protocol.receive(&Message::text(message.to_string())).unwrap();
            assert_eq!(result.0, expected);
        }
    }

    #[test]
    fn voice_rejects_damaged_or_unexpected_audio_replies() {
        for bytes in [
            &[][..],
            &[0x11, 0x93, 0x10, 0, 0, 0, 0, 1, 0, 0, 0],
            &[0x11, 0x91, 0x10, 0, 0, 0, 0, 1, 0, 0, 0, 8, 1],
            &[0x11, 0xf0, 0x10, 0, 0, 0, 0, 1, 0, 0, 0, 0],
        ] {
            assert!(doubao(bytes).is_err());
        }
        let (_, done) = doubao(&[0x11, 0x92, 0x10, 0, 0, 0, 0, 2, b'{', b'}']).unwrap();
        assert!(done);
    }
}
