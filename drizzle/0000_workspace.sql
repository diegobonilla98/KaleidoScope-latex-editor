CREATE TABLE projects (
  owner TEXT NOT NULL,
  id TEXT NOT NULL,
  rev TEXT NOT NULL,
  state TEXT NOT NULL,
  updated INTEGER NOT NULL,
  opened INTEGER NOT NULL,
  PRIMARY KEY (owner, id)
);
CREATE TABLE revisions (
  owner TEXT NOT NULL,
  project TEXT NOT NULL,
  rev TEXT NOT NULL,
  state TEXT NOT NULL,
  message TEXT NOT NULL,
  created INTEGER NOT NULL,
  PRIMARY KEY (owner, project, rev)
);
CREATE INDEX revisions_date ON revisions(owner, project, created DESC);
CREATE TABLE preferences (
  owner TEXT PRIMARY KEY NOT NULL,
  settings TEXT NOT NULL,
  credential TEXT
);
CREATE TABLE conversations (
  owner TEXT NOT NULL,
  project TEXT NOT NULL,
  id TEXT NOT NULL,
  title TEXT NOT NULL,
  updated INTEGER NOT NULL,
  PRIMARY KEY (owner, project, id)
);
CREATE TABLE messages (
  owner TEXT NOT NULL,
  project TEXT NOT NULL,
  conversation TEXT NOT NULL,
  id TEXT NOT NULL,
  role TEXT NOT NULL,
  body TEXT NOT NULL,
  created INTEGER NOT NULL,
  PRIMARY KEY (owner, project, conversation, id)
);
CREATE INDEX messages_date ON messages(owner, project, conversation, created);
CREATE TABLE proposals (
  owner TEXT NOT NULL,
  project TEXT NOT NULL,
  id TEXT NOT NULL,
  base TEXT NOT NULL,
  changes TEXT NOT NULL,
  status TEXT NOT NULL,
  created INTEGER NOT NULL,
  PRIMARY KEY (owner, project, id)
);
CREATE TABLE builds (
  owner TEXT NOT NULL,
  project TEXT NOT NULL,
  target TEXT NOT NULL,
  rev TEXT NOT NULL,
  artifact TEXT NOT NULL,
  PRIMARY KEY (owner, project, target)
);
CREATE TABLE usage (
  owner TEXT NOT NULL,
  id TEXT NOT NULL,
  created INTEGER NOT NULL,
  model TEXT NOT NULL,
  input INTEGER NOT NULL,
  output INTEGER NOT NULL,
  cost INTEGER NOT NULL,
  PRIMARY KEY (owner, id)
);
CREATE INDEX usage_date ON usage(owner, created);
