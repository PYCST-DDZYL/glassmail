"""SQLite storage: devices (hashed tokens), drafts and sends."""
import hashlib
import secrets
import sqlite3
import threading
import time
import uuid

SCHEMA = """
CREATE TABLE IF NOT EXISTS devices(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
  created_at REAL NOT NULL, revoked INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS drafts(
  id TEXT PRIMARY KEY, device_id TEXT NOT NULL, transcript TEXT NOT NULL,
  contact TEXT NOT NULL, to_email TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL,
  status TEXT NOT NULL, created_at REAL NOT NULL, sent_at REAL, error TEXT, ref TEXT);
CREATE INDEX IF NOT EXISTS drafts_device_sent ON drafts(device_id, sent_at);
"""


def token_hash(token):
    return hashlib.sha256(token.encode()).hexdigest()


class Store:
    def __init__(self, path):
        self.lock = threading.Lock()
        self.db = sqlite3.connect(str(path), check_same_thread=False, isolation_level=None)
        self.db.row_factory = sqlite3.Row
        self.db.executescript(SCHEMA)
        columns = {r['name'] for r in self.db.execute('PRAGMA table_info(drafts)')}
        if 'ref' not in columns:  # databases from 0.1
            self.db.execute('ALTER TABLE drafts ADD COLUMN ref TEXT')

    # devices -----------------------------------------------------------
    def add_device(self, name):
        token = 'gm_' + secrets.token_urlsafe(32)
        device_id = uuid.uuid4().hex[:12]
        with self.lock:
            self.db.execute('INSERT INTO devices VALUES(?,?,?,?,0)',
                            (device_id, name, token_hash(token), time.time()))
        return device_id, token

    def list_devices(self):
        return [dict(r) for r in self.db.execute(
            'SELECT id,name,created_at,revoked FROM devices ORDER BY created_at')]

    def revoke_device(self, device_id):
        with self.lock:
            return self.db.execute('UPDATE devices SET revoked=1 WHERE id=?', (device_id,)).rowcount

    def device_for_token(self, token):
        if not token:
            return None
        row = self.db.execute('SELECT id,name FROM devices WHERE token_hash=? AND revoked=0',
                              (token_hash(token),)).fetchone()
        return dict(row) if row else None

    # drafts ------------------------------------------------------------
    def save_draft(self, device_id, transcript, contact, to_email, subject, body):
        draft_id = uuid.uuid4().hex
        with self.lock:
            self.db.execute('INSERT INTO drafts(id,device_id,transcript,contact,to_email,subject,body,status,created_at)'
                            ' VALUES(?,?,?,?,?,?,?,?,?)',
                            (draft_id, device_id, transcript, contact, to_email, subject, body, 'draft', time.time()))
        return draft_id

    def claim_for_send(self, draft_id, device_id, ttl, max_per_hour):
        """Atomically move a draft to 'sending'. Returns (draft, error_code)."""
        now = time.time()
        with self.lock:
            row = self.db.execute('SELECT * FROM drafts WHERE id=? AND device_id=?',
                                  (draft_id, device_id)).fetchone()
            if not row:
                return None, 'draft_not_found'
            if row['status'] != 'draft':
                return None, 'draft_already_used'
            if now - row['created_at'] > ttl:
                return None, 'draft_expired'
            sent = self.db.execute("SELECT COUNT(*) FROM drafts WHERE device_id=? AND status IN ('sending','sent')"
                                   ' AND sent_at>?', (device_id, now - 3600)).fetchone()[0]
            if sent >= max_per_hour:
                return None, 'rate_limited'
            self.db.execute("UPDATE drafts SET status='sending', sent_at=? WHERE id=?", (now, draft_id))
            return dict(row), None

    def finish_send(self, draft_id, ok, error=None, ref=None):
        with self.lock:
            self.db.execute('UPDATE drafts SET status=?, error=?, ref=? WHERE id=?',
                            ('sent' if ok else 'failed', error, ref, draft_id))

    def purge(self, keep_seconds):
        """Delete finished drafts (and their e-mail text) older than keep_seconds.
        Drafts still 'sending' are kept so a crash mid-send is visible in history."""
        cutoff = time.time() - max(keep_seconds, 3600)  # the hourly send limit needs the last hour
        with self.lock:
            return self.db.execute("DELETE FROM drafts WHERE created_at<? AND status!='sending'", (cutoff,)).rowcount

    def history(self, limit=20):
        """Recent drafts without their text: when, which glasses, to whom, subject, outcome."""
        return [dict(r) for r in self.db.execute(
            'SELECT d.created_at, d.sent_at, d.status, d.contact, d.to_email, d.subject, d.error, d.ref,'
            ' COALESCE(v.name, d.device_id) AS device FROM drafts d LEFT JOIN devices v ON v.id=d.device_id'
            ' ORDER BY d.created_at DESC LIMIT ?', (limit,))]

    def cancel_draft(self, draft_id, device_id):
        with self.lock:
            return self.db.execute("UPDATE drafts SET status='cancelled' WHERE id=? AND device_id=? AND status='draft'",
                                   (draft_id, device_id)).rowcount
