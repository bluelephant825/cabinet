use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use chrono::{DateTime, Datelike, Duration as ChronoDuration, Timelike, Utc};
use serde::{Deserialize, Serialize};
use tempfile::NamedTempFile;
use utoipa::ToSchema;

use crate::error::{CoreError, CoreResult};
use crate::events::EventBus;
use crate::runner::{AgentRunner, StartAgentRunRequest};

/// Standard 5-field cron schedule (`minute hour day_of_month month day_of_week`).
#[derive(Debug, Clone)]
pub struct CronSchedule {
    minutes: Vec<u32>,
    hours: Vec<u32>,
    days_of_month: Vec<u32>,
    months: Vec<u32>,
    days_of_week: Vec<u32>,
}

impl CronSchedule {
    pub fn parse(expr: &str) -> CoreResult<Self> {
        let fields: Vec<&str> = expr.split_whitespace().collect();
        if fields.len() != 5 {
            return Err(CoreError::InvalidPath(format!(
                "cron expression must have 5 fields: {expr}"
            )));
        }
        Ok(Self {
            minutes: parse_field(fields[0], 0, 59)?,
            hours: parse_field(fields[1], 0, 23)?,
            days_of_month: parse_field(fields[2], 1, 31)?,
            months: parse_field(fields[3], 1, 12)?,
            days_of_week: parse_field(fields[4], 0, 6)?,
        })
    }

    pub fn matches(&self, dt: DateTime<Utc>) -> bool {
        let dow = dt.weekday().num_days_from_sunday();
        self.minutes.contains(&dt.minute())
            && self.hours.contains(&dt.hour())
            && self.days_of_month.contains(&dt.day())
            && self.months.contains(&dt.month())
            && self.days_of_week.contains(&dow)
    }

    /// Compute the next UTC timestamp strictly after `from` (bounded to 366 days).
    pub fn next_after(&self, from: DateTime<Utc>) -> Option<DateTime<Utc>> {
        let mut cursor = from
            .with_second(0)?
            .with_nanosecond(0)?
            + ChronoDuration::minutes(1);
        let limit = cursor + ChronoDuration::days(366);
        while cursor <= limit {
            if !self.months.contains(&cursor.month()) {
                cursor += ChronoDuration::days(1);
                cursor = cursor.with_hour(0)?.with_minute(0)?;
                continue;
            }
            if !self.days_of_month.contains(&cursor.day())
                || !self.days_of_week.contains(&cursor.weekday().num_days_from_sunday())
            {
                cursor += ChronoDuration::days(1);
                cursor = cursor.with_hour(0)?.with_minute(0)?;
                continue;
            }
            if !self.hours.contains(&cursor.hour()) {
                cursor += ChronoDuration::hours(1);
                cursor = cursor.with_minute(0)?;
                continue;
            }
            if self.minutes.contains(&cursor.minute()) {
                return Some(cursor);
            }
            cursor += ChronoDuration::minutes(1);
        }
        None
    }
}

fn parse_field(raw: &str, min: u32, max: u32) -> CoreResult<Vec<u32>> {
    let mut values = Vec::new();
    for part in raw.split(',') {
        let (base, step) = if let Some((b, s)) = part.split_once('/') {
            let step_val: u32 = s
                .parse()
                .map_err(|_| CoreError::InvalidPath(format!("invalid cron step: {raw}")))?;
            if step_val == 0 {
                return Err(CoreError::InvalidPath(format!("cron step cannot be 0: {raw}")));
            }
            (b, step_val)
        } else {
            (part, 1)
        };

        let (start, end) = if base == "*" {
            (min, max)
        } else if let Some((a, b)) = base.split_once('-') {
            let s = parse_num(a, min, max, raw)?;
            let e = parse_num(b, min, max, raw)?;
            if s > e {
                return Err(CoreError::InvalidPath(format!("invalid cron range: {raw}")));
            }
            (s, e)
        } else {
            let n = parse_num(base, min, max, raw)?;
            (n, n)
        };

        let mut v = start;
        while v <= end {
            if !values.contains(&v) {
                values.push(v);
            }
            v = match v.checked_add(step) {
                Some(next) => next,
                None => break,
            };
        }
    }
    values.sort_unstable();
    if values.is_empty() {
        return Err(CoreError::InvalidPath(format!("empty cron field: {raw}")));
    }
    Ok(values)
}

fn parse_num(token: &str, min: u32, max: u32, raw: &str) -> CoreResult<u32> {
    let n: u32 = token
        .parse()
        .map_err(|_| CoreError::InvalidPath(format!("invalid cron number: {raw}")))?;
    // Allow 7 as Sunday alias when max == 6
    let normalized = if max == 6 && n == 7 { 0 } else { n };
    if normalized < min || normalized > max {
        return Err(CoreError::InvalidPath(format!(
            "cron value {n} out of range [{min}, {max}]"
        )));
    }
    Ok(normalized)
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpsertScheduledJobRequest {
    pub id: String,
    pub cron: String,
    pub agent: String,
    #[serde(default)]
    pub cabinet: Option<String>,
    #[serde(default = "default_enabled")]
    pub enabled: bool,
    /// Optional provider id (`claude`, `codex`, `gemini`, `opencode`, `custom`).
    #[serde(default)]
    pub provider: Option<String>,
    /// Optional prompt executed via `AgentRunner` when the job triggers.
    #[serde(default)]
    pub prompt: Option<String>,
    /// Optional model name forwarded to the provider CLI.
    #[serde(default)]
    pub model: Option<String>,
    /// Optional executable when `provider == "custom"`.
    #[serde(default)]
    pub command: Option<String>,
    /// Optional extra CLI arguments.
    #[serde(default)]
    pub args: Vec<String>,
    /// Optional execution timeout in seconds.
    #[serde(default)]
    pub timeout_secs: Option<u64>,
}

fn default_enabled() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledJobInfo {
    pub id: String,
    pub cron: String,
    pub agent: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cabinet: Option<String>,
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub args: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_secs: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_run_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_triggered_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run_id: Option<String>,
    pub trigger_count: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SchedulerOkResponse {
    pub ok: bool,
    pub id: String,
}

struct StoredJob {
    info: ScheduledJobInfo,
    schedule: CronSchedule,
}

#[derive(Clone)]
pub struct JobScheduler {
    events: EventBus,
    jobs: Arc<Mutex<HashMap<String, StoredJob>>>,
    runner: Option<AgentRunner>,
    state_file: Option<PathBuf>,
}

impl JobScheduler {
    pub fn new(events: EventBus) -> Self {
        Self {
            events,
            jobs: Arc::new(Mutex::new(HashMap::new())),
            runner: None,
            state_file: None,
        }
    }

    pub fn with_persistence(events: EventBus, state_file: PathBuf) -> Self {
        let sched = Self {
            events,
            jobs: Arc::new(Mutex::new(HashMap::new())),
            runner: None,
            state_file: Some(state_file),
        };
        sched.load_from_disk();
        sched
    }

    pub fn with_runner(mut self, runner: AgentRunner) -> Self {
        self.runner = Some(runner);
        self
    }

    fn load_from_disk(&self) {
        let Some(ref path) = self.state_file else {
            return;
        };
        let Ok(raw) = fs::read_to_string(path) else {
            return;
        };
        let Ok(saved) = serde_json::from_str::<Vec<ScheduledJobInfo>>(&raw) else {
            return;
        };
        let mut map = self.jobs.lock().unwrap();
        let now = Utc::now();
        for mut info in saved {
            if let Ok(schedule) = CronSchedule::parse(&info.cron) {
                info.next_run_at = if info.enabled {
                    schedule.next_after(now).map(|dt| dt.to_rfc3339())
                } else {
                    None
                };
                map.insert(info.id.clone(), StoredJob { info, schedule });
            }
        }
    }

    fn persist_to_disk(&self) {
        let Some(ref path) = self.state_file else {
            return;
        };
        let snapshot = self.list();
        let Ok(json) = serde_json::to_string_pretty(&snapshot) else {
            return;
        };
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
            if let Ok(mut tmp) = NamedTempFile::new_in(parent) {
                if tmp.write_all(json.as_bytes()).is_ok() && tmp.as_file().sync_all().is_ok() {
                    let _ = tmp.persist(path);
                }
            }
        }
    }

    fn dispatch_run_if_configured(&self, job: &ScheduledJobInfo) -> Option<String> {
        let runner = self.runner.as_ref()?;
        let prompt = job
            .prompt
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())?;
        let provider = job
            .provider
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("claude")
            .to_string();

        let req = StartAgentRunRequest {
            provider,
            agent: job.agent.clone(),
            prompt: prompt.to_string(),
            conversation_id: None,
            cabinet: job.cabinet.clone(),
            model: job.model.clone(),
            title: Some(format!("Scheduled: {}", job.id)),
            trigger: Some("job".into()),
            command: job.command.clone(),
            args: job.args.clone(),
            env: HashMap::new(),
            timeout_secs: job.timeout_secs,
        };
        runner.start_run(req).ok().map(|run| run.id)
    }

    pub fn job_count(&self) -> usize {
        self.jobs.lock().unwrap().len()
    }

    pub fn list(&self) -> Vec<ScheduledJobInfo> {
        let map = self.jobs.lock().unwrap();
        let mut out: Vec<ScheduledJobInfo> = map.values().map(|j| j.info.clone()).collect();
        out.sort_by(|a, b| a.id.cmp(&b.id));
        out
    }

    pub fn upsert(&self, req: UpsertScheduledJobRequest) -> CoreResult<ScheduledJobInfo> {
        let id = req.id.trim().to_string();
        if id.is_empty() {
            return Err(CoreError::InvalidPath("job id cannot be empty".into()));
        }
        let schedule = CronSchedule::parse(&req.cron)?;
        let next_run_at = if req.enabled {
            schedule.next_after(Utc::now()).map(|dt| dt.to_rfc3339())
        } else {
            None
        };
        let info = ScheduledJobInfo {
            id: id.clone(),
            cron: req.cron,
            agent: req.agent,
            cabinet: req.cabinet,
            enabled: req.enabled,
            provider: req.provider,
            prompt: req.prompt,
            model: req.model,
            command: req.command,
            args: req.args,
            timeout_secs: req.timeout_secs,
            next_run_at,
            last_triggered_at: None,
            last_run_id: None,
            trigger_count: 0,
        };
        self.jobs.lock().unwrap().insert(
            id,
            StoredJob {
                info: info.clone(),
                schedule,
            },
        );
        self.persist_to_disk();
        Ok(info)
    }

    pub fn remove(&self, id: &str) -> CoreResult<SchedulerOkResponse> {
        let removed = self.jobs.lock().unwrap().remove(id);
        if removed.is_none() {
            return Err(CoreError::NotFound(format!("scheduled job {id}")));
        }
        self.persist_to_disk();
        Ok(SchedulerOkResponse {
            ok: true,
            id: id.to_string(),
        })
    }

    pub fn trigger_now(&self, id: &str) -> CoreResult<ScheduledJobInfo> {
        let snapshot_before_run = {
            let mut map = self.jobs.lock().unwrap();
            let job = map
                .get_mut(id)
                .ok_or_else(|| CoreError::NotFound(format!("scheduled job {id}")))?;
            let now = Utc::now();
            job.info.last_triggered_at = Some(now.to_rfc3339());
            job.info.trigger_count += 1;
            job.info.next_run_at = if job.info.enabled {
                job.schedule.next_after(now).map(|dt| dt.to_rfc3339())
            } else {
                None
            };
            job.info.clone()
        };

        let run_id = self.dispatch_run_if_configured(&snapshot_before_run);
        let final_snapshot = if let Some(ref rid) = run_id {
            let mut map = self.jobs.lock().unwrap();
            if let Some(job) = map.get_mut(id) {
                job.info.last_run_id = Some(rid.clone());
                job.info.clone()
            } else {
                snapshot_before_run
            }
        } else {
            snapshot_before_run
        };

        self.persist_to_disk();
        self.events.publish(
            "scheduler",
            "scheduler:triggered",
            Some(final_snapshot.id.clone()),
        );
        Ok(final_snapshot)
    }

    /// Evaluate all enabled jobs for the current minute and trigger any matches.
    pub fn tick(&self, now: DateTime<Utc>) -> Vec<String> {
        let mut matched: Vec<ScheduledJobInfo> = Vec::new();
        {
            let mut map = self.jobs.lock().unwrap();
            for job in map.values_mut() {
                if !job.info.enabled || !job.schedule.matches(now) {
                    continue;
                }
                job.info.last_triggered_at = Some(now.to_rfc3339());
                job.info.trigger_count += 1;
                job.info.next_run_at = job.schedule.next_after(now).map(|dt| dt.to_rfc3339());
                matched.push(job.info.clone());
            }
        }

        let mut triggered_ids = Vec::with_capacity(matched.len());
        for job in matched {
            let run_id = self.dispatch_run_if_configured(&job);
            if let Some(rid) = run_id {
                if let Some(stored) = self.jobs.lock().unwrap().get_mut(&job.id) {
                    stored.info.last_run_id = Some(rid);
                }
            }
            self.events
                .publish("scheduler", "scheduler:triggered", Some(job.id.clone()));
            triggered_ids.push(job.id);
        }

        if !triggered_ids.is_empty() {
            self.persist_to_disk();
        }
        triggered_ids
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;
    use tempfile::TempDir;

    #[test]
    fn parses_cron_and_computes_next_tick() {
        let sched = CronSchedule::parse("*/15 9-17 * * 1-5").unwrap();
        let mon_0900 = Utc.with_ymd_and_hms(2026, 12, 7, 9, 0, 0).unwrap();
        assert!(sched.matches(mon_0900));
        let next = sched.next_after(mon_0900).unwrap();
        assert_eq!(next, Utc.with_ymd_and_hms(2026, 12, 7, 9, 15, 0).unwrap());

        assert!(CronSchedule::parse("bad cron").is_err());
        assert!(CronSchedule::parse("*/0 * * * *").is_err());
    }

    #[test]
    fn registers_triggers_persists_and_ticks_jobs() {
        let tmp = TempDir::new().unwrap();
        let state_file = tmp.path().join("scheduled-jobs.json");
        let events = EventBus::new(16);
        let mut rx = events.subscribe();
        let scheduler = JobScheduler::with_persistence(events.clone(), state_file.clone());

        let job = scheduler
            .upsert(UpsertScheduledJobRequest {
                id: "daily-brief".into(),
                cron: "30 8 * * *".into(),
                agent: "chief-of-staff".into(),
                cabinet: Some("work".into()),
                enabled: true,
                provider: None,
                prompt: None,
                model: None,
                command: None,
                args: Vec::new(),
                timeout_secs: None,
            })
            .unwrap();
        assert!(job.next_run_at.is_some());

        let triggered = scheduler.trigger_now("daily-brief").unwrap();
        assert_eq!(triggered.trigger_count, 1);
        let evt = rx.try_recv().unwrap();
        assert_eq!(evt.event_type, "scheduler:triggered");
        assert_eq!(evt.path.as_deref(), Some("daily-brief"));

        let at_0830 = Utc.with_ymd_and_hms(2026, 12, 7, 8, 30, 0).unwrap();
        let ticked = scheduler.tick(at_0830);
        assert_eq!(ticked, vec!["daily-brief"]);

        // Reload from disk verifies persistence across daemon restarts.
        let reloaded = JobScheduler::with_persistence(events, state_file);
        assert_eq!(reloaded.job_count(), 1);
        assert_eq!(reloaded.list()[0].trigger_count, 2);
    }

    #[tokio::test]
    async fn scheduled_job_trigger_dispatches_agent_runner() {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path();
        fs::create_dir_all(root.join("work")).unwrap();

        let events = EventBus::new(32);
        let runner = AgentRunner::new(root.to_path_buf(), events.clone());
        let scheduler = JobScheduler::new(events).with_runner(runner.clone());

        scheduler
            .upsert(UpsertScheduledJobRequest {
                id: "nightly-audit".into(),
                cron: "0 2 * * *".into(),
                agent: "auditor".into(),
                cabinet: Some("work".into()),
                enabled: true,
                provider: Some("custom".into()),
                prompt: Some("Run nightly audit".into()),
                model: None,
                command: Some("/bin/sh".into()),
                args: vec!["-c".into(), "echo SCHEDULER_TO_RUNNER_OK".into()],
                timeout_secs: Some(10),
            })
            .unwrap();

        let triggered = scheduler.trigger_now("nightly-audit").unwrap();
        let run_id = triggered.last_run_id.expect("expected runner to be dispatched");

        let mut run = runner.get(&run_id).unwrap();
        for _ in 0..100 {
            run = runner.get(&run_id).unwrap();
            if run.status != "running" {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        assert_eq!(run.status, "completed");
        assert!(run.stdout.contains("SCHEDULER_TO_RUNNER_OK"));
    }
}
