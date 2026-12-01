"""Independent IMAP client for the opt-in loopback mail integration test."""
import email
import email.policy
from email.message import EmailMessage
import imaplib
import json
import os
import ssl
import sys
from uuid import UUID

action, token = sys.argv[1:]
UUID(token)
context = ssl.create_default_context(cafile=os.environ["SKYDOT_TEST_DRAFT_CA"])
port = int(os.environ["SKYDOT_TEST_DRAFT_PORT"])
assert 1024 <= port <= 65535
client = imaplib.IMAP4_SSL("127.0.0.1", port, ssl_context=context, timeout=12)
try:
    client.login("reviewer@example.test", "fixture-local-password")
    original = f"<source-{token}@example.test>"
    subject = f"Review {token}"
    if action == "seed":
        msg = EmailMessage()
        msg["Message-ID"] = original
        msg["References"] = "<ancestor@example.test>"
        msg["Subject"] = subject
        msg["From"] = "sender@example.test"
        msg["Reply-To"] = "review-queue@example.test"
        msg["To"] = "reviewer@example.test"
        msg.set_content("The delivery date is Friday.")
        assert client.append("INBOX", None, None, msg.as_bytes(policy=email.policy.SMTP))[0] == "OK"
    elif action in ("verify", "verify-unused"):
        def select(folder):
            assert client.select(folder, readonly=True)[0] == "OK"

        def search(header, value):
            status, rows = client.uid("SEARCH", None, "HEADER", header, value)
            assert status == "OK"
            return rows[0].split()

        select("INBOX")
        ids = search("Message-ID", original)
        assert len(ids) == 1
        assert b"\\Seen" not in client.uid("FETCH", ids[0], "(FLAGS)")[1][0]
        select("Brouillons")
        ids = search("In-Reply-To", original)
        if action == "verify-unused":
            assert not ids
            select("Sent")
            assert not search("In-Reply-To", original)
            print(json.dumps({"matchingDrafts": 0, "originalUnread": True, "matchingSentMessages": 0}))
            sys.exit(0)
        assert len(ids) == 1
        response = client.uid("FETCH", ids[0], "(FLAGS BODY.PEEK[])")[1][0]
        assert b"\\Draft" in response[0]
        msg = email.message_from_bytes(response[1], policy=email.policy.default)
        assert msg["In-Reply-To"] == original and str(msg["References"]).split() == ["<ancestor@example.test>", original]
        assert msg["Subject"] == "Re: 审核后的回复"
        assert [a.addr_spec for a in msg["To"].addresses] == ["first@example.test", "second@example.test"]
        assert msg.get_body(preferencelist=("plain",)).get_content().splitlines() == [
            "同意在周五交付。", "Please send the final checklist."
        ]
        select("Sent")
        assert not search("In-Reply-To", original)
        print(json.dumps({"matchingDrafts": 1, "originalUnread": True, "matchingSentMessages": 0}))
    else:
        raise ValueError("expected seed or verify")
finally:
    client.logout()
