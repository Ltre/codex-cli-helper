package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

const artifactStateFile = "session-artifacts.json"
const artifactAuditInterval = time.Minute

type artifactSession struct {
	ID, Directory, Title, Created, Modified, Revision string
}

type artifactNode struct {
	Path, Modified, Version, Identity, SHA256 string
	Directory, Writing                        bool
	Size                                      int64
	Error                                     string
}

type artifactManifest struct {
	artifactSession
	Entries []artifactNode
}

type savedArtifact struct {
	Directory                 bool
	Version, Identity, SHA256 string
	Size, LocalModified       int64
}

type savedArtifactSession struct {
	Owner, Environment, Base, Location string
	Entries                            map[string]savedArtifact
	Temporary                          map[string]bool
	Move                               *artifactMove
}

type artifactDiskState struct {
	Root     string
	Sessions map[string]*savedArtifactSession
}

type artifactRow struct {
	artifactNode
	State, Detail string
}

type artifactSessionView struct {
	Key, Username, Environment, Location, Error string
	artifactSession
	Entries []artifactRow
}

type artifactAccount struct {
	client *webClient
	cancel context.CancelFunc
}

type artifactJob struct {
	ctx         context.Context
	cancel      context.CancelFunc
	readCancel  context.CancelFunc
	client      *webClient
	environment environment
	key, root   string
	wake        chan struct{}
	checkPath   string
	forceCheck  bool
	view        artifactSessionView
}

type artifactSync struct {
	mu        sync.Mutex
	dataDir   string
	state     artifactDiskState
	accounts  map[accountKey]*artifactAccount
	jobs      map[string]*artifactJob
	problems  map[string]string
	downloads chan struct{}
	revision  uint64
}

func loadArtifactSync(dataDir string) (*artifactSync, error) {
	syncer := &artifactSync{
		dataDir: dataDir, accounts: make(map[accountKey]*artifactAccount), jobs: make(map[string]*artifactJob),
		problems: make(map[string]string), downloads: make(chan struct{}, 4),
	}
	raw, err := os.ReadFile(filepath.Join(dataDir, artifactStateFile))
	if err == nil {
		if err := json.Unmarshal(raw, &syncer.state); err != nil {
			return nil, fmt.Errorf("无法读取产物同步记录：%w", err)
		}
	} else if !os.IsNotExist(err) {
		return nil, err
	}
	if syncer.state.Sessions == nil {
		syncer.state.Sessions = make(map[string]*savedArtifactSession)
	}
	return syncer, nil
}

func (s *artifactSync) save() error {
	raw, err := json.Marshal(s.state)
	if err != nil {
		return err
	}
	return writeWorkspacePreference(s.dataDir, artifactStateFile, raw)
}

func (s *artifactSync) root() string {
	if s == nil {
		return ""
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.state.Root
}

func (s *artifactSync) configure(directory string) error {
	directory, err := filepath.EvalSymlinks(directory)
	if err != nil {
		return err
	}
	directory, err = filepath.Abs(directory)
	if err != nil {
		return err
	}
	handle, err := openArtifactRoot(directory)
	if err != nil {
		return err
	}
	defer handle.Close()
	s.mu.Lock()
	defer s.mu.Unlock()
	old := s.state.Root
	if strings.EqualFold(old, directory) {
		return nil
	}
	probe := ".codex-transfer-" + receiverID()
	file, err := handle.OpenFile(probe, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return fmt.Errorf("无法写入所选目录：%w", err)
	}
	if err := errors.Join(file.Close(), handle.Remove(probe)); err != nil {
		return err
	}
	s.state.Root = directory
	if err := s.save(); err != nil {
		s.state.Root = old
		return fmt.Errorf("无法保存产物接收目录：%w", err)
	}
	for _, job := range s.jobs {
		job.cancel()
	}
	clear(s.jobs)
	clear(s.problems)
	for key, account := range s.accounts {
		account.stop()
		s.startAccount(key, account)
	}
	s.revision++
	return nil
}

func (a *artifactAccount) stop() {
	if a.cancel != nil {
		a.cancel()
	}
}

func (s *artifactSync) attach(client *webClient) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	key := client.key()
	if old := s.accounts[key]; old != nil {
		if old.client == client {
			return
		}
		s.stopAccount(key)
	}
	account := &artifactAccount{client: client}
	s.accounts[key] = account
	s.startAccount(key, account)
}

func (s *artifactSync) detach(client *webClient) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	key := client.key()
	if account := s.accounts[key]; account != nil && account.client == client {
		s.stopAccount(key)
	}
}

func (s *artifactSync) stopAccount(key accountKey) {
	s.accounts[key].stop()
	delete(s.accounts, key)
	for id, job := range s.jobs {
		if job.client.key() == key {
			job.cancel()
			delete(s.jobs, id)
		}
	}
	for problem := range s.problems {
		if strings.HasPrefix(problem, key.scope()+"|") {
			delete(s.problems, problem)
		}
	}
	s.revision++
}

func (s *artifactSync) close() {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for key := range s.accounts {
		s.stopAccount(key)
	}
}

func (s *artifactSync) startAccount(key accountKey, account *artifactAccount) {
	if s.state.Root == "" {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	account.cancel = cancel
	go s.runAccount(ctx, key, account.client, s.state.Root)
}

func artifactDelay(ctx context.Context, delay time.Duration) bool {
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

func (s *artifactSync) runAccount(ctx context.Context, key accountKey, client *webClient, root string) {
	type watcher struct {
		environment
		cancel context.CancelFunc
	}
	active := make(map[string]watcher)
	defer func() {
		for _, current := range active {
			current.cancel()
		}
	}()
	refresh := func(envs []environment) {
		for id, current := range active {
			if !slices.Contains(envs, current.environment) {
				current.cancel()
				delete(active, id)
			}
		}
		for _, env := range envs {
			if _, exists := active[env.ID]; exists || !validArtifactEnvironment(env.ID) {
				continue
			}
			envCtx, cancel := context.WithCancel(ctx)
			active[env.ID] = watcher{env, cancel}
			go s.runEnvironment(envCtx, client, root, env)
		}
	}
	refresh(client.account.Environments)
	for ctx.Err() == nil {
		var result struct{ Account customer }
		check, cancel := context.WithTimeout(ctx, 8*time.Second)
		err := client.json(check, http.MethodGet, "/api/me", nil, nil, &result)
		cancel()
		if ctx.Err() != nil {
			return
		}
		switch {
		case err == nil && result.Account.ID == key.id && !result.Account.Admin:
			refresh(result.Account.Environments)
			s.problem(ctx, key.scope()+"|account", "")
		case err == nil:
			refresh(nil)
			s.problem(ctx, key.scope()+"|account", client.account.Username+"：登录身份已变化")
		default:
			var response *webResponseError
			if errors.As(err, &response) && (response.code == http.StatusUnauthorized || response.code == http.StatusForbidden) {
				refresh(nil)
			}
			s.problem(ctx, key.scope()+"|account", client.account.Username+"："+err.Error())
		}
		if !artifactDelay(ctx, 8*time.Second) {
			return
		}
	}
}

func (s *artifactSync) problem(ctx context.Context, key, message string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if ctx.Err() != nil || s.problems[key] == message {
		return
	}
	if message == "" {
		delete(s.problems, key)
	} else {
		s.problems[key] = message
	}
	s.revision++
}

func (s *artifactSync) runEnvironment(ctx context.Context, client *webClient, root string, env environment) {
	scope := client.key().scope() + "|" + env.ID
	jobs := make(map[string]*artifactJob)
	defer func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		for _, job := range jobs {
			job.cancel()
			if s.jobs[job.key] == job {
				delete(s.jobs, job.key)
				s.revision++
			}
		}
		if s.accounts[client.key()] != nil && strings.EqualFold(s.state.Root, root) {
			if _, exists := s.problems[scope]; exists {
				delete(s.problems, scope)
				s.revision++
			}
		}
	}()
	var after string
	for ctx.Err() == nil {
		query := url.Values{"environment": {env.ID}}
		if after != "" {
			query.Set("after", after)
		}
		var listing struct {
			Revision string
			Sessions []artifactSession
		}
		request, cancel := context.WithTimeout(ctx, 24*time.Second)
		err := client.json(request, http.MethodGet, "/api/session-artifacts", query, nil, &listing)
		cancel()
		if ctx.Err() != nil {
			return
		}
		if err != nil {
			s.problem(ctx, scope, client.account.Username+" · "+env.String()+"："+err.Error())
			after = ""
			if !artifactDelay(ctx, 3*time.Second) {
				return
			}
			continue
		}
		s.problem(ctx, scope, "")
		s.mu.Lock()
		if ctx.Err() == nil {
			s.applyListing(ctx, client, root, env, scope, listing.Sessions, jobs, after == "")
		}
		s.mu.Unlock()
		after = listing.Revision
	}
}

// The caller holds the manager lock. Only a successful listing can end a session's sync.
func (s *artifactSync) applyListing(ctx context.Context, client *webClient, root string, env environment,
	scope string, sessions []artifactSession, jobs map[string]*artifactJob, recovered bool) {
	seen := make(map[string]bool, len(sessions))
	for _, remote := range sessions {
		if !validArtifactID(remote.ID) {
			continue
		}
		seen[remote.ID] = true
		job := jobs[remote.ID]
		if job == nil {
			life, cancel := context.WithCancel(ctx)
			key := scope + "|" + remote.ID
			job = &artifactJob{ctx: life, cancel: cancel, client: client, environment: env, key: key, root: root, wake: make(chan struct{}, 1)}
			job.view = artifactSessionView{Key: key, Username: client.account.Username, Environment: env.String(), artifactSession: remote}
			jobs[remote.ID], s.jobs[key] = job, job
			s.revision++
			go s.runJob(job)
			continue
		}
		previous := job.view.artifactSession
		if previous == remote && !recovered {
			continue
		}
		job.view.artifactSession = remote
		s.revision++
		if previous.Directory != remote.Directory || previous.Title != remote.Title {
			if job.readCancel != nil {
				job.readCancel()
			}
		}
		if previous.Directory != remote.Directory || previous.Title != remote.Title || previous.Revision != remote.Revision || recovered {
			job.signal()
		}
	}
	for id, job := range jobs {
		if !seen[id] {
			job.cancel()
			delete(jobs, id)
			if s.jobs[job.key] == job {
				delete(s.jobs, job.key)
				s.revision++
			}
		}
	}
}

func (job *artifactJob) signal() {
	select {
	case job.wake <- struct{}{}:
	default:
	}
}

func (s *artifactSync) view() (uint64, string, []artifactSessionView, []string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	rows := make([]artifactSessionView, 0, len(s.jobs))
	for _, job := range s.jobs {
		view := job.view
		view.Entries = slices.Clone(view.Entries)
		rows = append(rows, view)
	}
	slices.SortFunc(rows, func(a, b artifactSessionView) int {
		if byTime := strings.Compare(b.Modified, a.Modified); byTime != 0 {
			return byTime
		}
		return strings.Compare(a.Key, b.Key)
	})
	problems := make([]string, 0, len(s.problems))
	for _, issue := range s.problems {
		problems = append(problems, issue)
	}
	slices.Sort(problems)
	return s.revision, s.state.Root, rows, problems
}

func (s *artifactSync) recheck(key, path string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if job := s.jobs[key]; job != nil {
		job.checkPath, job.forceCheck = path, true
		job.signal()
	}
}

func (s *artifactSync) runJob(job *artifactJob) {
	var audited time.Time
	for job.ctx.Err() == nil {
		s.mu.Lock()
		current := job.view.artifactSession
		checkPath, force := job.checkPath, job.forceCheck
		job.checkPath, job.forceCheck = "", false
		round, cancel := context.WithCancel(job.ctx)
		job.readCancel = cancel
		s.mu.Unlock()

		audit := force || time.Since(audited) >= artifactAuditInterval
		retry, err := s.reconcile(round, job, current, checkPath, audit)
		cancel()
		if err == nil && audit {
			audited = time.Now()
		}
		s.mu.Lock()
		job.readCancel = nil
		if job.ctx.Err() == nil && !errors.Is(err, context.Canceled) {
			message := ""
			if err != nil {
				message = err.Error()
			}
			if job.view.Error != message {
				job.view.Error = message
				s.revision++
			}
		}
		s.mu.Unlock()
		delay := artifactAuditInterval
		if err != nil || retry {
			delay = 5 * time.Second
		}
		timer := time.NewTimer(delay)
		select {
		case <-job.ctx.Done():
		case <-job.wake:
		case <-timer.C:
		}
		timer.Stop()
	}
}
