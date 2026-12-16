-- cospi-runner 状态表(D1)
CREATE TABLE IF NOT EXISTS task (
  id TEXT PRIMARY KEY,
  ts TEXT NOT NULL,
  status TEXT NOT NULL,            -- running | done | failed
  logs TEXT,                       -- JSON 数组
  result TEXT,                     -- JSON(沙箱 return 值)
  error TEXT,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  code_len INTEGER NOT NULL DEFAULT 0
);

-- issue#64 固化函数面(deployed 档):清单 + 入口源码单行落 D1(code ≤32KB);
-- allow_hosts=函数显式白名单(逗号分隔,空=零外呼),执行时与运维 CAP_HOSTS 取交集。
CREATE TABLE IF NOT EXISTS fn (
  name TEXT PRIMARY KEY,
  version TEXT NOT NULL,
  entry TEXT NOT NULL,
  runtime TEXT NOT NULL,
  description TEXT,
  input_schema TEXT,
  allow_hosts TEXT NOT NULL DEFAULT '',
  timeout_ms INTEGER NOT NULL,
  max_artifact_bytes INTEGER NOT NULL,
  triggers TEXT,
  code TEXT NOT NULL,
  created_ts TEXT NOT NULL
);
