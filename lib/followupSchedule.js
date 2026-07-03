'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_FILE = path.join(__dirname, '../data/followupSchedules.json');

function load() {
  try {
    const data = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    if (!Array.isArray(data.jobs)) data.jobs = [];
    return data;
  } catch {
    return { jobs: [] };
  }
}

function save(data) {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
}

function addJob(job) {
  const data = load();
  const id = crypto.randomUUID();
  const rec = {
    id,
    status: 'scheduled',
    createdAt: new Date().toISOString(),
    ...job,
  };
  data.jobs.push(rec);
  save(data);
  return rec;
}

function updateJob(id, patch) {
  const data = load();
  const job = data.jobs.find(j => j.id === id);
  if (!job) return false;
  Object.assign(job, patch);
  save(data);
  return true;
}

function getPendingJobs() {
  return load().jobs.filter(j => j.status === 'scheduled');
}

module.exports = {
  addJob,
  updateJob,
  getPendingJobs,
};
