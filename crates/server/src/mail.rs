use lettre::message::Mailbox;
use lettre::{AsyncSmtpTransport, AsyncTransport, Message, Tokio1Executor};

use crate::codes::Purpose;

/// Sends codes by email. Without a mail service it prints them, which is only for tests.
pub enum Mail {
    Terminal,
    /// Sends the address and the code to a test in the same process.
    Channel(tokio::sync::mpsc::UnboundedSender<(String, String)>),
    Smtp {
        transport: Box<AsyncSmtpTransport<Tokio1Executor>>,
        from: Mailbox,
    },
}

type Fail = Box<dyn std::error::Error + Send + Sync>;

impl Mail {
    /// `url` has the form `smtps://user:password@mail.example.com`. `from` is the sender address.
    pub fn smtp(url: &str, from: &str) -> Result<Self, Fail> {
        Ok(Self::Smtp {
            transport: Box::new(
                AsyncSmtpTransport::<Tokio1Executor>::from_url(url)?
                    .timeout(Some(std::time::Duration::from_secs(15)))
                    .build(),
            ),
            from: from.parse()?,
        })
    }

    pub async fn send(&self, email: &str, purpose: Purpose, code: &str) -> Result<(), Fail> {
        match self {
            Self::Terminal => println!("code {email} {code}"),
            Self::Channel(codes) => codes.send((email.into(), code.into()))?,
            Self::Smtp { transport, from } => {
                transport.send(message(from, email, purpose, code)?).await?;
            }
        }
        Ok(())
    }
}

fn message(from: &Mailbox, email: &str, purpose: Purpose, code: &str) -> Result<Message, Fail> {
    let (subject, zh, en) = match purpose {
        Purpose::SignIn => (
            format!("小舒登录验证码 {code} · Paige sign-in code"),
            "你正在登录小舒。",
            "You are signing in to Paige.",
        ),
        Purpose::Delete => (
            format!("小舒注销验证码 {code} · Paige account deletion code"),
            "你正在注销小舒账号。注销后无法恢复。",
            "You are deleting your Paige account. This cannot be undone.",
        ),
    };
    let body = format!(
        "{zh}\n验证码：{code}\n10 分钟内有效。不要告诉任何人。如果不是你本人操作，请忽略这封邮件。\n\n\
         {en}\nCode: {code}\nThe code works for 10 minutes. Do not share it. If this was not you, ignore this email.\n"
    );
    Ok(Message::builder()
        .from(from.clone())
        .to(Mailbox::new(None, email.parse()?))
        .subject(subject)
        .body(body)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_mail_says_what_the_code_does() {
        let from = "Paige <paige@example.com>".parse().unwrap();
        let sign_in = message(&from, "a@example.com", Purpose::SignIn, "123456").unwrap();
        let delete = message(&from, "a@example.com", Purpose::Delete, "123456").unwrap();
        assert_ne!(sign_in.formatted(), delete.formatted());
        assert!(message(&from, "a@example.com\r\nBcc: b@example.com", Purpose::SignIn, "1").is_err());
    }

    #[test]
    fn rejects_a_wrong_mail_service_address() {
        assert!(Mail::smtp("http://mail.example.com", "a@example.com").is_err());
        assert!(Mail::smtp("smtps://u:p@mail.example.com", "a@example.com").is_ok());
    }
}
