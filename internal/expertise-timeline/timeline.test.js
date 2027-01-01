'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.resolve(__dirname, '../..');
const pagePath = path.join(__dirname, 'index.html');
const html = fs.readFileSync(pagePath, 'utf8');

function extract(id, type) {
  const re = new RegExp('<script' + type + ' id="' + id + '">([\\s\\S]*?)</script>');
  const match = html.match(re);
  assert.ok(match, 'missing script ' + id);
  return match[1];
}

const data = JSON.parse(extract('story-data', ' type="application/json"'));
const sandbox = {};
vm.runInNewContext(extract('story-logic', ''), sandbox);
const api = sandbox.StoryAPI;

function byId(id) {
  return data.milestones.find(m => m.id === id);
}

test('chronology and source rules stay consistent', () => {
  const errors = Array.from(api.audit(data));
  assert.equal(errors.length, 0, errors.join('\n'));
  const amazon = data.employers.find(e => e.id === 'amazon');
  assert.equal(amazon.start, '2007-03');
  assert.equal(amazon.end, '2008-04');
  assert.equal(byId('kindle-api').thread === byId('sitb-pages').thread, false);
  assert.equal(byId('hughes-videodisc').thread === byId('hughes-3d').thread, false);
  assert.equal(byId('hughes-videodisc').start, '1990-04');
  assert.notEqual(byId('hughes-videodisc').start, '1989-04');
  assert.match(data.questions.find(q => q.id === 'q-hughes').datedNote, /1989/);
  assert.ok(byId('sitb-pages').start < amazon.start);
  assert.equal(byId('kindle-api').evidence.includes('confirmed-by-richard'), true);
  assert.equal(byId('sitb-pages').evidence.includes('confirmed-by-richard'), true);
  assert.equal(byId('sitb-pages').evidence.includes('tentative-date'), true);
  assert.equal(byId('sitb-pages').dateStatus, 'tentative');
  assert.match(byId('sitb-pages').summary, /designed and built this server technology from scratch/);
  assert.match(byId('sitb-pages').laneCopy.compute.title, /designed and built from scratch/);
  assert.match(byId('sitb-pages').detail.join(' '), /petabyte-scale and 3x faster/);
  assert.match(byId('sitb-pages').detail.join(' '), /80 TB, 500 million images, and a 30 percent cut/);
  assert.match(byId('sitb-pages').detail.join(' '), /confirmed authorship, not those numbers/);
  assert.equal(byId('azure-storage').evidence.includes('confirmed-by-richard'), true);
  assert.equal(byId('azure-storage').evidence.includes('portfolio-documented'), true);
  assert.match(byId('azure-storage').laneCopy.compute.title, /single-bit memory errors/);
  assert.match(byId('azure-storage').laneCopy.compute.title, /about every 4 days/);
  assert.match(byId('azure-storage').laneCopy.compute.subtitle, /memory bit-error rate/);
  assert.match(byId('azure-storage').laneCopy.compute.subtitle, /not his design/);
  assert.match(byId('azure-storage').summary, /single-bit memory errors/);
  assert.match(byId('azure-storage').summary, /MTBF of a bit error/);
  assert.match(byId('azure-storage').summary, /about every 4 days/);
  assert.match(byId('azure-storage').summary, /Richard confirmed a mitigation/);
  assert.match(byId('azure-storage').summary, /rebooted immediately to take itself out of rotation/);
  assert.match(byId('azure-storage').summary, /re-synced from the other replicas/);
  assert.match(byId('azure-storage').detail.join(' '), /500,000 compute nodes/);
  assert.match(byId('azure-storage').detail.join(' '), /matched the MTBF of a bit error/);
  assert.match(byId('azure-storage').detail.join(' '), /Richard confirmed a mitigation/);
  assert.match(byId('azure-storage').detail.join(' '), /local copy disagreed with the other copies/);
  assert.match(byId('azure-storage').detail.join(' '), /derived arithmetic/i);
  assert.match(byId('azure-storage').detail.join(' '), /2,000,000 machine-days/);
  assert.match(byId('azure-storage').detail.join(' '), /5,500 years/);
  assert.equal(byId('azure-storage').summary.includes('personal deployment') ||
    byId('azure-storage').detail.join(' ').includes('personal deployment'), true);
  assert.match(byId('azure-storage').detail.join(' '), /not a personal deployment or his design/);
  assert.match(byId('azure-storage').detail.join(' '), /does not assign the design or the implementation/);
  assert.match(byId('azure-storage').detail.join(' '), /Whether the crashes then ended is still unconfirmed/);
  assert.doesNotMatch(byId('azure-storage').detail.join(' '), /did not say whether a fix shipped/);
  assert.match(byId('azure-storage').detail.join(' '), /consensus implementation/);
  assert.match(byId('azure-storage').detail.join(' '), /range of systems he worked in, not systems he deployed/);
  const azureStory = [
    byId('azure-storage').title,
    byId('azure-storage').summary,
    byId('azure-storage').laneCopy.compute.title,
    byId('azure-storage').laneCopy.compute.subtitle,
    byId('azure-storage').detail.join(' '),
    byId('azure-storage').caveats.join(' ')
  ].join('\n');
  assert.doesNotMatch(azureStory, /\bweekly\b/i);
  assert.doesNotMatch(azureStory, /crash stopped|stopped the crash|no longer crashed|errors stopped/i);
  assert.doesNotMatch(azureStory, /he designed|he implemented|Richard designed|Richard implemented|his implementation/i);
  assert.doesNotMatch(byId('azure-storage').summary + byId('azure-storage').title + byId('azure-storage').laneCopy.compute.title, /shipped/);
  assert.ok(byId('azure-storage').sources.includes('Portfolio role entry (Windows Azure Storage)'));
  assert.ok(byId('azure-storage').sources.includes('Richard, chat answer 2026-11-21/22'));
  const azureOutcome = data.questions.find(q => q.id === 'q-azure-outcome');
  assert.ok(azureOutcome);
  assert.equal(azureOutcome.priority, 14);
  assert.deepEqual(azureOutcome.refs, ['azure-storage']);
  assert.match(azureOutcome.prompt, /Did the crash stop after the replication-and-reboot fix, and was that fix your design, your implementation, or the team's\?/);
  assert.doesNotMatch(azureOutcome.prompt, /weekly/);
  const azureAnswered = data.answered.find(q => q.id === 'q-azure-outcome-answered');
  assert.ok(azureAnswered);
  assert.equal(azureAnswered.status, 'answered');
  assert.deepEqual(azureAnswered.refs, ['azure-storage']);
  assert.match(azureAnswered.prompt, /After the bit-error finding/);
  assert.match(azureAnswered.prompt, /did the weekly crash stop/);
  assert.equal(data.questions.some(q => q.prompt.includes('did the weekly crash stop')), false);
  assert.equal(data.questions.some(q => q.id === 'q-scale'), false);
  assert.match(data.tracks.find(t => t.id === 'compute').blurb, /Chips to hundreds of thousands of cloud computers is the range of systems he worked in, not systems he deployed/);
  for (const revision of data.revisions) {
    assert.doesNotMatch(revision.label, /year numbers default to hidden/i);
    assert.doesNotMatch(revision.label, /years are hidden/i);
    assert.doesNotMatch(revision.label, api.YEAR_RE);
  }
  const bookPages = data.revisions.find(r => r.whenLabel === '17 November 2026');
  assert.match(bookPages.label, /designed and built the book-page image system/);
  assert.match(bookPages.label, /debugging inside the employer's fleet/);
  const priorStorage = data.revisions.find(r => r.whenLabel === '20 November 2026');
  assert.match(priorStorage.label, /single-bit memory errors/);
  assert.match(priorStorage.label, /fleet crash rate/);
  assert.match(priorStorage.label, /remains a question/);
  const storageRate = data.revisions.find(r => r.whenLabel === '24 November 2026');
  assert.ok(storageRate);
  assert.match(storageRate.label, /about every 4 days/);
  assert.match(storageRate.label, /earlier question on that bar is answered/);
  assert.match(storageRate.label, /derived arithmetic/);
  assert.doesNotMatch(storageRate.label, /\bweekly\b/i);
  assert.doesNotMatch(storageRate.label, api.YEAR_RE);
  const xboxRevision = data.revisions.find(r => r.whenLabel === '27 November 2026');
  assert.ok(xboxRevision);
  assert.match(xboxRevision.label, /Xbox Advanced Technology Group/);
  assert.match(xboxRevision.label, /team membership only/);
  assert.doesNotMatch(xboxRevision.label, api.YEAR_RE);
  const azureOn = api.initialState(data);
  azureOn.selected = 'azure-storage';
  azureOn.showYears = true;
  const azureShown = api.viewModel(data, azureOn).detail.join('\n');
  assert.match(azureShown, /Richard, chat answer 2026-11-21\/22/);
  assert.match(azureShown, /Answered question: Storage crash after the bit-error finding/);
  assert.match(azureShown, /Open question: Crash stop and authorship of the fix/);
  azureOn.showYears = false;
  const azureHidden = api.viewModel(data, azureOn).detail.join('\n');
  assert.doesNotMatch(azureHidden, api.YEAR_RE);
  assert.match(azureHidden, /Source: Richard, chat answer/);
  assert.match(api.popoutLines(data, byId('azure-storage'), true).join('\n'), /2026-11-21\/22/);
  assert.doesNotMatch(api.popoutLines(data, byId('azure-storage'), false).join('\n'), api.YEAR_RE);
  const answeredCard = api.viewModel(data, api.initialState(data)).answered.map(q => q.ask + '\n' + q.prompt).join('\n');
  assert.match(answeredCard, /Answered\. Storage crash after the bit-error finding/);
  assert.match(answeredCard, /did the weekly crash stop/);
});

test('original Xbox ATG is a separate portfolio project from Forza', () => {
  const xbox = byId('xbox-atg');
  const forza = byId('forza');
  assert.ok(xbox);
  assert.equal(xbox.thread, 'xbox-atg');
  assert.notEqual(xbox.thread, forza.thread);
  assert.equal(xbox.dateStatus, 'portfolio-documented');
  assert.equal(xbox.dateSource, 'project');
  assert.equal(xbox.employerId, 'ms1');
  assert.equal(forza.employerId, 'ms1');
  assert.equal(xbox.start, '2002-01');
  assert.equal(xbox.end, '2005-05');
  assert.equal(forza.start, '2002-01');
  assert.equal(forza.end, '2005-05');
  assert.deepEqual(xbox.tracks, ['compute', 'authoring']);
  assert.equal(xbox.trackStatus.compute, 'documented');
  assert.equal(xbox.trackStatus.authoring, 'documented');
  assert.deepEqual(forza.tracks, ['compute', 'authoring']);
  assert.equal(forza.trackStatus.compute, 'documented');
  assert.equal(forza.trackStatus.authoring, 'documented');
  assert.equal(forza.evidence.includes('confirmed-by-richard'), true);
  assert.equal(forza.evidence.includes('portfolio-documented'), true);
  assert.equal(forza.thread, 'forza');
  assert.equal(forza.title, 'Console audio, physics, and streaming');
  assert.equal(forza.laneCopy.compute.title, 'Sound, physics, and scenery keep up with a live race');
  assert.equal(forza.laneCopy.compute.subtitle, 'Geometry streams from the disc on the original console work');
  assert.equal(forza.laneCopy.authoring.title, 'No-code, data-driven UI the design team authored with');
  assert.equal(forza.laneCopy.authoring.subtitle, 'UI defined as data instead of hand-written code — the pattern agents now use to drive creation tools');
  assert.match(forza.detail.join('\n'), /no-code, data-driven mechanism the design team used internally/);
  assert.match(forza.detail.join('\n'), /does not claim the Forza system used AI/);
  assert.match(forza.sources.join('\n'), /Richard's confirmation, 11 December 2026/);
  assert.match(forza.sources.join('\n'), /created UI frameworks for Forza Motorsport/);
  assert.match(forza.sources.join('\n'), /Portfolio project list/);
  assert.equal(forza.caveats.length, 0);
  assert.equal(xbox.laneCopy.compute.title, 'Helping console developers get more out of the original Xbox');
  assert.equal(xbox.laneCopy.compute.subtitle, 'SDK and low-level optimization work for game developers');
  assert.equal(xbox.laneCopy.authoring.title, 'Tools that streamline the console developer experience');
  assert.equal(xbox.laneCopy.authoring.subtitle, 'SDK design for game developers');
  assert.deepEqual(xbox.sources, [
    'Portfolio device card',
    'Portfolio project list',
    'Original Xbox dashboard hidden team credits (public video), found 2026-11-24'
  ]);
  assert.match(xbox.summary, /Advanced Technology Group/);
  assert.match(xbox.summary, /SDK design/);
  assert.match(xbox.summary, /low-level optimization/);
  assert.match(xbox.detail.join(' '), /not the Microsoft employer span/);
  assert.match(xbox.detail.join(' '), /different project/);
  assert.match(xbox.detail.join(' '), /does not name a shipped title/);
  assert.match(xbox.caveats.join(' '), /team membership only/);
  assert.match(xbox.caveats.join(' '), /does not say what he did or when he joined/);
  const alwaysVisible = [
    xbox.title,
    xbox.summary,
    xbox.short,
    xbox.detail.join('\n'),
    xbox.caveats.join('\n'),
    xbox.laneCopy.compute.title,
    xbox.laneCopy.compute.subtitle,
    xbox.laneCopy.authoring.title,
    xbox.laneCopy.authoring.subtitle
  ].join('\n');
  assert.doesNotMatch(alwaysVisible, api.YEAR_RE);
  assert.doesNotMatch(alwaysVisible, /Eggsbox|@[a-z0-9.-]+\.[a-z]{2,}/i);

  const question = data.questions.find(item => item.id === 'q-xbox-atg');
  assert.ok(question);
  assert.equal(question.priority, 15);
  assert.equal(data.questions[13].id, 'q-azure-outcome');
  assert.equal(data.questions[13].priority, 14);
  assert.equal(data.questions[13].prompt, 'Did the crash stop after the replication-and-reboot fix, and was that fix your design, your implementation, or the team\'s?');
  assert.equal(data.questions[14].id, 'q-xbox-atg');
  assert.deepEqual(question.refs, ['xbox-atg', 'forza']);
  assert.equal(question.prompt, 'Your name is in the original Xbox dashboard\'s hidden team credits, but the portfolio dates your Xbox ATG and Forza work from January 2002. Did you join the Xbox team before the November 2001 launch, and what did you work on that got you into those credits?');
  assert.match(question.datedNote, /January 2002 – May 2005/);
  assert.match(question.datedNote, /November 2001/);
  assert.match(question.datedNote, /not yet reconciled/);
  assert.match(question.datedNote, /project dates, not employment dates/);

  const yearsOn = api.initialState(data);
  yearsOn.showYears = true;
  yearsOn.selected = 'xbox-atg';
  const shown = api.viewModel(data, yearsOn);
  assert.match(shown.questions.map(item => item.prompt).join('\n'), /January 2002/);
  assert.match(shown.questions.map(item => item.prompt).join('\n'), /November 2001/);
  assert.match(shown.questions.map(item => item.dated).join('\n'), /not yet reconciled/);
  assert.match(shown.detail.join('\n'), /Open question: Xbox credit and the portfolio window/);
  assert.match(api.popoutLines(data, xbox, true).join('\n'), /January 2002/);
  assert.match(api.popoutLines(data, xbox, true).join('\n'), /found 2026-11-24/);

  const yearsOff = api.initialState(data);
  yearsOff.showYears = false;
  yearsOff.selected = 'xbox-atg';
  const hidden = api.viewModel(data, yearsOff);
  assert.doesNotMatch(api.flatten(hidden).join('\n'), api.YEAR_RE);
  assert.match(hidden.detail.join('\n'), /team membership only/);
  assert.match(hidden.detail.join('\n'), /Original Xbox dashboard hidden team credits/);
  assert.doesNotMatch(hidden.detail.join('\n'), /2026-11-24/);
  assert.equal(hidden.questions.find(item => item.ask.endsWith('Xbox credit and the portfolio window')).dated, '');
  assert.doesNotMatch(hidden.questions.map(item => item.prompt).join('\n'), api.YEAR_RE);
  assert.doesNotMatch(api.popoutLines(data, xbox, false).join('\n'), api.YEAR_RE);

  const forzaUi = data.questions.find(item => item.id === 'q-forza-ui-data');
  assert.ok(forzaUi);
  assert.equal(forzaUi.priority, 16);
  assert.equal(data.questions[15].id, 'q-forza-ui-data');
  assert.deepEqual(forzaUi.refs, ['forza']);
  assert.equal(forzaUi.prompt, 'At Forza, what did the UI data describe (screen layout, navigation flow, bindings to live game data?), and did designers edit it in a dedicated tool or by hand?');
  assert.equal(data.answered.some(item => item.id === 'q-forza-ui-data'), false);
  assert.match(data.tracks.find(track => track.id === 'authoring').blurb, /data-driven UI the design team authored with/);
  assert.doesNotMatch(data.tracks.find(track => track.id === 'authoring').blurb, /used AI|artificial intelligence/i);

  const forzaOn = api.initialState(data);
  forzaOn.selected = 'forza';
  forzaOn.showYears = true;
  const forzaShown = api.viewModel(data, forzaOn).detail.join('\n');
  assert.match(forzaShown, /Open question: Xbox credit and the portfolio window/);
  assert.match(forzaShown, /Open question: Forza UI data and how designers edited it/);
  assert.match(forzaShown, /Richard's confirmation, 11 December 2026/);
  assert.match(forzaShown, /Authoring: No-code, data-driven UI the design team authored with/);
  assert.equal(forza.summary, 'Real-time sound and physics driven from the game world, plus geometry streaming from disc to the screen, on the original Forza work.');
  forzaOn.showYears = false;
  const forzaHidden = api.viewModel(data, forzaOn).detail.join('\n');
  assert.doesNotMatch(forzaHidden, api.YEAR_RE);
  assert.match(forzaHidden, /Richard's confirmation/);
  assert.match(forzaHidden, /Open question: Forza UI data and how designers edited it/);

  const state = api.initialState(data);
  state.viewStart = 2000 * 12;
  state.visibleMonths = 80;
  state.trackWidth = 4000;
  state.showYears = true;
  const lanes = api.viewModel(data, state).lanes;
  const compute = lanes.find(lane => lane.id === 'compute').bars;
  const authoring = lanes.find(lane => lane.id === 'authoring').bars;
  const forzaBar = compute.find(bar => bar.id === 'forza');
  const forzaAuthoring = authoring.find(bar => bar.id === 'forza');
  const xboxCompute = compute.find(bar => bar.id === 'xbox-atg');
  const xboxAuthoring = authoring.find(bar => bar.id === 'xbox-atg');
  const xaml = authoring.find(bar => bar.id === 'xaml');
  assert.ok(forzaBar && forzaAuthoring && xboxCompute && xboxAuthoring && xaml);
  assert.notEqual(forzaBar.row, xboxCompute.row);
  assert.equal(forzaBar.nudged, true);
  assert.equal(xboxCompute.nudged, true);
  assert.equal(forzaBar.headline, forza.laneCopy.compute.title);
  assert.equal(forzaAuthoring.headline, forza.laneCopy.authoring.title);
  assert.equal(forzaAuthoring.fullSubtitle, forza.laneCopy.authoring.subtitle);
  assert.notEqual(forzaBar.headline, forzaAuthoring.headline);
  assert.equal(forzaAuthoring.dashed, false);
  assert.equal(xboxCompute.headline, xbox.laneCopy.compute.title);
  assert.equal(xboxAuthoring.headline, xbox.laneCopy.authoring.title);
  assert.notEqual(xboxCompute.headline, xboxAuthoring.headline);
  assert.equal(forzaBar.when, api.formatSpan(forza, true));
  assert.equal(xboxCompute.when, api.formatSpan(xbox, true));
  function overlaps(a, b) {
    return a.row === b.row && a.left < b.left + b.width - 0.5 && b.left < a.left + a.width - 0.5;
  }
  assert.equal(overlaps(forzaBar, xboxCompute), false);
  assert.equal(overlaps(forzaAuthoring, xboxAuthoring), false);
  assert.equal(overlaps(xboxAuthoring, xaml), false);
  assert.equal(byId('xaml').start, '2005-05');
  assert.equal(byId('xaml').end, '2007-01');
  assert.equal(byId('xaml').laneCopy.authoring.title, 'On-screen tools for laying out an interface');
});

test('DAQRI is on the compute lane for the employer window, and visible story text has no years', () => {
  const daqri = byId('daqri');
  const employer = data.employers.find(e => e.id === 'daqri');
  assert.equal(daqri.thread, 'daqri');
  assert.deepEqual(daqri.tracks, ['compute', 'authoring']);
  assert.equal(daqri.trackStatus.compute, 'documented');
  assert.equal(daqri.trackStatus.authoring, 'documented');
  assert.equal(daqri.evidence.includes('confirmed-by-richard'), true);
  assert.equal(daqri.evidence.includes('portfolio-documented'), true);
  assert.equal(daqri.dateSource, 'employer');
  assert.equal(daqri.dateStatus, 'portfolio-documented');
  assert.equal(daqri.employerId, 'daqri');
  assert.equal(daqri.start, '2015-03');
  assert.equal(daqri.end, '2016-06');
  assert.equal(daqri.start, employer.start);
  assert.equal(daqri.end, employer.end);
  assert.equal(daqri.current, false);
  assert.equal(daqri.laneCopy.compute.title, "Led the helmet's stack from firmware to cloud");
  assert.equal(daqri.laneCopy.compute.subtitle, 'A 70-person organization, taken to commercial launch');
  assert.equal(daqri.laneCopy.authoring.title, 'A toolkit places interface panels on the head, the body, or the world');
  assert.equal(daqri.laneCopy.authoring.subtitle, 'An industrial helmet with depth and thermal sensing');
  assert.deepEqual(daqri.sources, [
    'Portfolio experience file',
    'Portfolio device card',
    "Richard's own account (3 December 2026)"
  ]);
  const daqriStory = [
    daqri.title,
    daqri.summary,
    daqri.detail.join('\n'),
    daqri.laneCopy.compute.title,
    daqri.laneCopy.compute.subtitle,
    daqri.laneCopy.authoring.title,
    daqri.laneCopy.authoring.subtitle
  ].join('\n');
  assert.match(daqriStory, /70-person organization/);
  assert.match(daqriStory, /sensor-fusion timestamp fix/);
  assert.match(daqriStory, /leads and architects reporting to him/);
  assert.match(daqriStory, /device fleet management, not the hundreds-of-thousands-of-machines cloud claim/);
  assert.match(daqriStory, /public CES keynote/);
  assert.match(daqri.detail.join(' '), /Richard's own account is that/);
  assert.match(daqri.detail.join(' '), /he took the DAQRI Smart Helmet to commercial launch/);
  assert.match(daqri.detail.join(' '), /No launch date was stated/);
  assert.match(daqri.laneCopy.compute.subtitle, /70-person organization/);
  assert.match(daqri.laneCopy.compute.subtitle, /commercial launch/);
  assert.doesNotMatch(daqriStory, /left out of this story/);
  assert.doesNotMatch(daqriStory, /no shipped status|states no shipped|does not state a shipped/i);
  assert.doesNotMatch(daqriStory, /Mortenson|\bBIM\b/);
  assert.doesNotMatch(daqri.detail.join('\n'), /\b(January|February|March|April|May|June|July|August|September|October|November|December)\b/);
  for (const key of ['launch', 'launchDate', 'launchMonth', 'launchYear', 'shipped', 'shipDate', 'customers', 'units']) {
    assert.equal(Object.prototype.hasOwnProperty.call(daqri, key), false, key);
  }
  assert.doesNotMatch(daqriStory, api.YEAR_RE);

  const kinect = byId('kinect');
  assert.equal(kinect.evidence.includes('confirmed-by-richard'), true);
  assert.equal(kinect.tracks.includes('authoring'), true);
  assert.equal(kinect.laneCopy.authoring.title, 'Body tracking becomes on-screen interaction');
  const kinectDetail = kinect.detail.join('\n');
  assert.match(kinectDetail, /Richard's own account attaches a portfolio patent about ergonomic cursor mapping/);
  assert.match(kinectDetail, /same-period evidence on this bar/);
  assert.match(kinectDetail, /PHIZ \(physical interaction zone\)/);
  assert.match(kinectDetail, /upper-arm rotation and elbow flexion/);
  assert.match(kinectDetail, /ergonomic neutral point in front of the body/);
  assert.match(kinectDetail, /The patent text itself does not name Kinect/);
  assert.doesNotMatch(kinectDetail, /not attached/);
  assert.doesNotMatch(kinectDetail, /\bUS\s*\d|\bpatent number\b/i);
  assert.deepEqual(kinect.sources, [
    'Portfolio project list',
    'Portfolio device card',
    "Richard's own account (3 December 2026)"
  ]);
  assert.doesNotMatch(kinectDetail, api.YEAR_RE);

  for (const milestone of data.milestones) {
    assert.doesNotMatch(milestone.title, api.YEAR_RE, milestone.id + ' title');
    for (const track of milestone.tracks) {
      const face = milestone.laneCopy[track];
      assert.doesNotMatch(face.title, api.YEAR_RE, milestone.id + ' ' + track + ' title');
      assert.doesNotMatch(face.subtitle, api.YEAR_RE, milestone.id + ' ' + track + ' subtitle');
    }
    for (const paragraph of milestone.detail) {
      assert.doesNotMatch(paragraph, api.YEAR_RE, milestone.id + ' detail');
    }
  }
  for (const question of data.questions) {
    assert.doesNotMatch(question.ask, api.YEAR_RE, question.id);
  }
  const yearsOff = api.initialState(data);
  yearsOff.showYears = false;
  const hiddenQuestions = api.viewModel(data, yearsOff).questions.map(q => q.ask + '\n' + q.prompt).join('\n');
  assert.doesNotMatch(hiddenQuestions, api.YEAR_RE);

  assert.equal(data.questions.length, 19);
  assert.equal(data.questions.find(q => q.id === 'q-azure-outcome').prompt, 'Did the crash stop after the replication-and-reboot fix, and was that fix your design, your implementation, or the team\'s?');
  assert.equal(data.questions.find(q => q.id === 'q-xbox-atg').prompt, 'Your name is in the original Xbox dashboard\'s hidden team credits, but the portfolio dates your Xbox ATG and Forza work from January 2002. Did you join the Xbox team before the November 2001 launch, and what did you work on that got you into those credits?');
  assert.equal(data.questions.find(q => q.id === 'q-forza-ui-data').prompt, 'At Forza, what did the UI data describe (screen layout, navigation flow, bindings to live game data?), and did designers edit it in a dedicated tool or by hand?');
  assert.equal(data.answered.some(q => q.id === 'q-azure-outcome' || q.id === 'q-xbox-atg' || q.id === 'q-forza-ui-data'), false);

  const priorRevision = data.revisions.find(r => r.whenLabel === '4 December 2026');
  assert.ok(priorRevision);
  assert.match(priorRevision.label, /Richard's own 3 December account/);
  assert.match(priorRevision.label, /DAQRI on the compute lane/);
  assert.match(priorRevision.label, /Kinect authoring bar/);
  assert.match(priorRevision.label, /does not name Kinect/);
  assert.doesNotMatch(priorRevision.label, api.YEAR_RE);
  const launchRevision = data.revisions.find(r => r.whenLabel === '8 December 2026');
  assert.ok(launchRevision);
  assert.match(launchRevision.label, /DAQRI bar now carries Richard's confirmation/);
  assert.match(launchRevision.label, /took the helmet to commercial launch/);
  assert.match(launchRevision.label, /No launch date is stated/);
  assert.doesNotMatch(launchRevision.label, api.YEAR_RE);
  const forzaRevision = data.revisions.find(r => r.whenLabel === '11 December 2026');
  assert.ok(forzaRevision);
  assert.match(forzaRevision.label, /Forza bar now also sits on the authoring lane/);
  assert.match(forzaRevision.label, /no-code, data-driven mechanism/);
  assert.match(forzaRevision.label, /does not claim the Forza system used AI/);
  assert.match(forzaRevision.label, /Compute-lane copy is unchanged/);
  assert.doesNotMatch(forzaRevision.label, api.YEAR_RE);
  const revision = data.revisions.find(r => r.whenLabel === '15 December 2026');
  assert.ok(revision);
  assert.equal(data.revisions.length, 23);
  assert.match(revision.label, /agentic authoring card is no longer a hoped-for pipeline/);
  assert.match(revision.label, /no-code spatial rendering system that AI assistants author through MCP/);
  assert.match(revision.label, /stays off the axis until a start month is known/);
  assert.match(revision.label, /separate thread from the fan-question agent/);
  assert.doesNotMatch(revision.label, /Quintar/);
  assert.doesNotMatch(revision.label, api.YEAR_RE);
  const axisRevision = data.revisions.find(r => r.whenLabel === '18 December 2026');
  assert.ok(axisRevision);
  assert.match(axisRevision.label, /moves onto the axis for the approved window/);
  assert.match(axisRevision.label, /deterministic layer validates, guides, and enforces guard-rails/);
  assert.match(axisRevision.label, /readable spatial notation and a cross-platform player/);
  assert.match(axisRevision.label, /no shipped claim/);
  assert.match(axisRevision.label, /separate thread from the fan-question agent until he confirms/);
  assert.match(axisRevision.label, /asks only about that split/);
  assert.doesNotMatch(axisRevision.label, /Quintar|Zebra|\bSnap\b|SPECS/);
  assert.doesNotMatch(axisRevision.label, api.YEAR_RE);
  assert.equal(data.revisions.filter(r => r.whenLabel === '27 November 2026').length, 1);
  assert.equal(data.revisions.filter(r => r.whenLabel === '4 December 2026').length, 1);
  assert.equal(data.revisions.filter(r => r.whenLabel === '8 December 2026').length, 1);
  assert.equal(data.revisions.filter(r => r.whenLabel === '11 December 2026').length, 1);
  assert.equal(data.revisions.filter(r => r.whenLabel === '15 December 2026').length, 1);
  assert.equal(data.revisions.filter(r => r.whenLabel === '18 December 2026').length, 1);
  assert.equal(data.revisions.filter(r => r.whenLabel === '19 December 2026').length, 1);
  assert.equal(data.revisions.filter(r => r.whenLabel === '22 December 2026').length, 1);
  assert.equal(data.revisions.filter(r => r.whenLabel === '25 December 2026').length, 1);
  assert.equal(data.revisions.filter(r => r.whenLabel === '29 December 2026').length, 2);
  assert.equal(data.revisions.filter(r => r.whenLabel === '1 January 2027').length, 1);

  const state = api.initialState(data);
  state.showYears = true;
  state.viewStart = 2010 * 12;
  state.visibleMonths = 16 * 12;
  state.trackWidth = 4800;
  const lanes = api.viewModel(data, state).lanes;
  const computeBar = lanes.find(lane => lane.id === 'compute').bars.find(bar => bar.id === 'daqri');
  const authoringBar = lanes.find(lane => lane.id === 'authoring').bars.find(bar => bar.id === 'daqri');
  const storage = lanes.find(lane => lane.id === 'compute').bars.find(bar => bar.id === 'azure-storage');
  const quintar = lanes.find(lane => lane.id === 'compute').bars.find(bar => bar.id === 'quintar-renderer');
  assert.ok(computeBar && authoringBar && storage && quintar);
  assert.equal(computeBar.headline, daqri.laneCopy.compute.title);
  assert.equal(computeBar.fullSubtitle, daqri.laneCopy.compute.subtitle);
  assert.equal(computeBar.fullWhen, api.formatSpan(daqri, true));
  assert.match(computeBar.fullWhen, /March 2015/);
  assert.match(computeBar.fullWhen, /June 2016/);
  assert.equal(computeBar.dashed, false);
  assert.equal(authoringBar.headline, daqri.laneCopy.authoring.title);
  assert.notEqual(computeBar.headline, authoringBar.headline);
  function overlaps(a, b) {
    return a.row === b.row && a.left < b.left + b.width - 0.5 && b.left < a.left + a.width - 0.5;
  }
  assert.equal(overlaps(computeBar, storage), false);
  assert.equal(overlaps(computeBar, quintar), false);
  assert.ok(computeBar.left > storage.left);
  assert.ok(quintar.left > computeBar.left);

  const selected = api.initialState(data);
  selected.selected = 'daqri';
  selected.showYears = true;
  const shown = api.viewModel(data, selected);
  assert.ok(shown.chips.includes('Richard'));
  assert.ok(shown.chips.includes('Portfolio'));
  assert.match(shown.connection, /Same story: Industrial environments registered to a spatial map/);
  assert.match(shown.detail.join('\n'), /Heterogeneous compute/);
  assert.match(shown.detail.join('\n'), /Multimodal authoring/);
  assert.match(shown.detail.join('\n'), /Industrial environments registered to a spatial map is the same story thread/);
  assert.match(shown.detail.join('\n'), /Richard's own account \(3 December 2026\)/);
  assert.match(api.popoutLines(data, daqri, true).join('\n'), /March 2015/);
  selected.showYears = false;
  const hidden = api.viewModel(data, selected);
  assert.doesNotMatch(hidden.detail.join('\n'), api.YEAR_RE);
  assert.doesNotMatch(api.popoutLines(data, daqri, false).join('\n'), api.YEAR_RE);
  assert.match(hidden.detail.join('\n'), /sensor-fusion timestamp fix/);

  const kinectOn = api.initialState(data);
  kinectOn.selected = 'kinect';
  assert.match(api.viewModel(data, kinectOn).detail.join('\n'), /does not name Kinect/);
  assert.match(api.viewModel(data, kinectOn).detail.join('\n'), /PHIZ/);
  kinectOn.showYears = false;
  assert.doesNotMatch(api.viewModel(data, kinectOn).detail.join('\n'), api.YEAR_RE);
});

test('each lane has at least one milestone', () => {
  assert.equal(data.tracks.length, 5);
  for (const track of data.tracks) {
    const n = data.milestones.filter(m => m.tracks.includes(track.id)).length;
    assert.ok(n >= 1, track.id + ' is empty');
  }
  const threads = new Map();
  for (const m of data.milestones) {
    const set = threads.get(m.thread) || new Set();
    m.tracks.forEach(t => set.add(t));
    threads.set(m.thread, set);
  }
  assert.ok([...threads.values()].some(set => set.size >= 2));
});

test('year numbers default off, and the toggle can show them', () => {
  const state = api.initialState(data);
  assert.equal(state.showYears, false);
  const loaded = api.flatten(api.viewModel(data, state)).join('\n');
  assert.match(loaded, /Year numbers are hidden/);
  assert.doesNotMatch(loaded, /\b(19|20)\d\d\b/);
  assert.match(html, /id="toggle-years" aria-pressed="false"/);
  state.showYears = true;
  assert.equal(state.fitted, false);
  assert.equal(state.scale, 1);
  assert.equal(state.windowMonths, 48);
  assert.equal(api.WINDOW_MONTHS, 48);
  assert.equal(api.scaleReadout(1, 48, false), '4 years · 1×');
  const shownDefault = api.flatten(api.viewModel(data, state)).join('\n');
  assert.match(shownDefault, /Year numbers are shown/);
  assert.match(shownDefault, /\b1986\b/);
  assert.match(shownDefault, /Open questions/);

  const span = api.axisSpanMonths(data);
  const view = 720;
  const width = api.trackWidthForMonths(data, view, 48);
  assert.ok(Math.abs(api.monthsInView(data, width, view) - 48) < 0.05);
  const atEnd = width - view;
  assert.ok(atEnd > view, '4 years is wider than the viewport so history can scroll');
  const rightFrac = (atEnd + view) / width;
  assert.ok(Math.abs(rightFrac - 1) < 0.001);

  const oldWidth = 4000;
  const scrollLeft = 2500;
  const pointer = 120;
  const frac = (scrollLeft + pointer) / oldWidth;
  const nextWidth = oldWidth * 1.4;
  const nextScroll = api.zoomScroll(oldWidth, nextWidth, scrollLeft, pointer);
  assert.ok(Math.abs((nextScroll + pointer) / nextWidth - frac) < 1e-9);

  state.showYears = false;
  const hiddenText = api.flatten(api.viewModel(data, state)).join('\n');
  assert.doesNotMatch(hiddenText, api.YEAR_RE);
  assert.match(hiddenText, /Year numbers are hidden/);
  assert.match(hiddenText, /Heterogeneous compute/);

  for (const milestone of data.milestones) {
    assert.equal(api.formatSpan(milestone, false), '');
    const off = api.initialState(data);
    off.showYears = false;
    off.selected = milestone.id;
    assert.doesNotMatch(api.viewModel(data, off).detail.join('\n'), api.YEAR_RE, milestone.id);
    assert.doesNotMatch(api.popoutLines(data, milestone, false).join('\n'), api.YEAR_RE, milestone.id);
    const popOn = api.popoutLines(data, milestone, true).join('\n');
    assert.match(popOn, new RegExp(milestone.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    if (milestone.summary) assert.match(popOn, /.{12,}/);
    const storyOnly = text => text.split('\n').filter(line => !line.startsWith('Source:')).join('\n');
    if (milestone.placement === 'undated') assert.doesNotMatch(storyOnly(popOn), api.YEAR_RE, milestone.id);
    else assert.match(popOn, api.YEAR_RE, milestone.id);
    const on = api.initialState(data);
    on.showYears = true;
    on.selected = milestone.id;
    const detail = api.viewModel(data, on).detail.join('\n');
    if (milestone.placement === 'undated') assert.doesNotMatch(storyOnly(detail), api.YEAR_RE, milestone.id);
    else assert.match(detail, api.YEAR_RE, milestone.id);
  }

  const prosthetic = api.popoutLines(data, data.milestones.find(m => m.id === 'prosthetic'), true).join('\n');
  assert.match(prosthetic, /1991/);
  assert.match(prosthetic, /New Resolutions/);
  assert.match(prosthetic, /10 mW/);
  assert.doesNotMatch(prosthetic, /Vice President|Senior Software|Principal Consultant/);

  const on = api.initialState(data);
  on.showYears = true;
  on.selected = 'prosthetic';
  const onText = api.flatten(api.viewModel(data, on)).join('\n');
  assert.match(onText, /\b2007\b/);
  assert.match(onText, /Amazon\.com/);
  assert.match(onText, /1989/);
  assert.doesNotMatch(onText, /Vice President|Senior Software|Principal Consultant|@/);
  assert.match(html, /id="toggle-years" aria-pressed="false"/);
  assert.match(html, /id="year-status">Year numbers are hidden\./);
  assert.doesNotMatch(html, /user-scalable\s*=\s*no/);
});

test('the timeline and its controls come before the questions', () => {
  const fitAt = html.indexOf('id="fit"');
  const zoomAt = html.indexOf('id="zoom-in"');
  const timelineAt = html.indexOf('id="timeline"');
  const questionsAt = html.indexOf('id="questions"');
  const introAt = html.indexOf('id="intro"');
  assert.ok(fitAt > 0 && zoomAt > fitAt && timelineAt > zoomAt);
  const detailAt = html.indexOf('id="detail"');
  assert.ok(timelineAt < detailAt && detailAt < questionsAt);
  assert.ok(questionsAt < introAt);
  assert.match(html, /id="label-col"/);
  assert.match(html, /id="plot"/);
  assert.match(html, /class="sheet"/);
  assert.match(html, /class="prose"/);
  assert.doesNotMatch(html, /max-width:\s*1180px/);
  assert.doesNotMatch(html, /grid-template-columns:\s*minmax\(0,\s*1fr\)\s*320px/);
  assert.match(html, /<html lang="en" data-theme="dark">/);
  assert.match(html, /expertise-timeline-theme/);
  assert.match(html, /id="toggle-theme"/);
  assert.doesNotMatch(html, /prefers-color-scheme/);
  assert.doesNotMatch(html, /matchMedia/);
  assert.match(html, /Open questions/);
  assert.match(html, /Evidence/);
});

test('quarter labels sit in each calendar quarter and hide when the scale is tight', () => {
  const span = api.axisSpanMonths(data);
  const axisStart = 1986 * 12;
  const wide = api.trackWidthForMonths(data, 1200, 48);
  const marks = api.quarterMarks(data, wide, true).filter(m => m.label);
  assert.ok(marks.length > 4);
  ['Q1', 'Q2', 'Q3', 'Q4'].forEach(label => {
    assert.ok(marks.some(m => m.label === label), label);
  });
  function expectCenter(year, quarter) {
    const center = year * 12 + (quarter - 1) * 3 + 1.5;
    const left = (center - axisStart) / span * wide;
    const found = marks.find(m => Math.abs(m.left - left) < 1);
    assert.ok(found, 'missing Q' + quarter + ' ' + year);
    assert.equal(found.label, 'Q' + quarter);
  }
  expectCenter(2025, 1);
  expectCenter(2025, 2);
  expectCenter(2025, 3);
  expectCenter(2025, 4);
  const q1 = marks.find(m => m.label === 'Q1' && Math.abs(m.left - ((2025 * 12 + 1.5 - axisStart) / span * wide)) < 1);
  const q2 = marks.find(m => m.label === 'Q2' && Math.abs(m.left - ((2025 * 12 + 4.5 - axisStart) / span * wide)) < 1);
  assert.ok(q2.left - q1.left > api.QUARTER_MIN_PX);

  const fitted = api.quarterMarks(data, 1100, true).filter(m => m.label);
  assert.equal(fitted.length, 0);
  const hidden = api.quarterMarks(data, wide, false).filter(m => m.label);
  assert.equal(hidden.length, 0);
  const off = api.initialState(data);
  off.showYears = false;
  off.trackWidth = wide;
  const hiddenQuarters = api.viewModel(data, off);
  assert.equal(hiddenQuarters.quarters.length, 0);
  const withoutRevisionLog = api.flatten(Object.assign({}, hiddenQuarters, { revisions: [] })).join('\n');
  assert.doesNotMatch(withoutRevisionLog, /\bQ[1-4]\b/);
  assert.match(hiddenQuarters.revisions.join('\n'), /Q1–Q4/);
  const on = api.initialState(data);
  on.showYears = true;
  on.trackWidth = wide;
  const labels = api.viewModel(data, on).quarters.map(q => q.label);
  assert.ok(labels.includes('Q1') && labels.includes('Q4'));
});

test('zoom scale runs from 0.2× to 200× around the 4 year default', () => {
  assert.equal(api.SCALE_MIN, 0.2);
  assert.equal(api.SCALE_MAX, 200);
  assert.equal(api.visibleMonthsForScale(1), 48);
  assert.ok(Math.abs(api.visibleMonthsForScale(0.2) - 240) < 1e-9);
  assert.ok(Math.abs(api.visibleMonthsForScale(200) - 48 / 200) < 1e-9);
  assert.equal(api.clampScale(0.01), 0.2);
  assert.equal(api.clampScale(900), 200);
  assert.equal(api.clampScale(1), 1);
  const span = api.axisSpanMonths(data);
  const fitScale = 48 / span;
  assert.ok(fitScale < 0.2);
  assert.equal(api.scaleReadout(fitScale, span, true), 'Full span · Fit');
  assert.equal(api.scaleReadout(1, 48, false), '4 years · 1×');
  assert.doesNotMatch(api.scaleReadout(200, 48 / 200, false), api.YEAR_RE);
  assert.doesNotMatch(api.scaleReadout(0.2, 240, false), api.YEAR_RE);
  assert.equal(api.PINCH_COMPRESS_POWER, 3);
  assert.ok(Math.abs(api.pinchScale(1, 0.8) - Math.pow(0.8, 3)) < 1e-12);
  assert.equal(api.pinchScale(1, 0.5), 0.2);
  assert.ok(Math.abs(api.pinchScale(4, 0.5) - 4 * Math.pow(0.5, 3)) < 1e-12);
  assert.ok(Math.abs(api.pinchScale(1, 2) - 2) < 1e-12);
  assert.equal(api.pinchScale(1, 1), 1);
  assert.equal(api.pinchScale(1, 0.01), 0.2);
  assert.equal(api.pinchScale(150, 2), 200);
  const compressed = api.pinchScale(1, api.wheelRatio(80));
  const split = api.pinchScale(1, api.wheelRatio(30 + 50));
  assert.ok(Math.abs(compressed - split) < 1e-12);
  const after = api.pinchScale(1, 0.8);
  assert.ok(Math.abs(api.pinchScale(after, 0.8) - after * Math.pow(0.8, 3)) < 1e-12);

  const axisStart = 1986 * 12;
  const axisEnd = axisStart + span;
  const viewStart = axisEnd - 48;
  const pointerFrac = 0.25;
  const focal = viewStart + pointerFrac * 48;
  const nextVisible = 48 / 200;
  const nextStart = api.zoomViewStart(viewStart, 48, nextVisible, pointerFrac, axisStart, axisEnd);
  assert.ok(Math.abs((nextStart + pointerFrac * nextVisible) - focal) < 1e-6);
  assert.ok(nextStart >= axisStart && nextStart + nextVisible <= axisEnd + 1e-6);

  const widened = api.zoomViewStart(axisEnd - 4, 4, 240, 0.9, axisStart, axisEnd);
  assert.equal(widened, axisEnd - 240);
  const atLeft = api.zoomViewStart(axisStart + 1, 8, 240, 0.1, axisStart, axisEnd);
  assert.equal(atLeft, axisStart);

  const capped = api.layoutWidth(1200, 48 / 200, span);
  assert.ok(capped <= api.MAX_LAYOUT_PX);
  assert.ok(capped < 1200 * span / (48 / 200));
  const quarterPx = 1200 * 3 / (48 / 200);
  assert.ok(quarterPx > api.QUARTER_MIN_PX);
  const fittedQuarter = api.quarterMarks(data, 1400, true).filter(m => m.label);
  assert.equal(fittedQuarter.length, 0);
});

test('year labels follow the visible plot, including a year whose January is off screen', () => {
  const span = api.axisSpanMonths(data);
  const axisStart = 1986 * 12;
  const axisEnd = axisStart + span;
  function labeled(viewStart, visible, width, showYears = true) {
    const state = api.initialState(data);
    state.viewStart = viewStart;
    state.visibleMonths = visible;
    state.trackWidth = width;
    state.showYears = showYears;
    return api.viewModel(data, state).ticks.filter(t => t.year);
  }
  function expectYears(viewStart, visible, width, years) {
    const ticks = labeled(viewStart, visible, width);
    ticks.forEach((tick, index) => {
      if (index === 0) return;
      assert.ok(tick.label >= ticks[index - 1].label + api.YEAR_LABEL_PX - 0.01);
    });
    ticks.forEach(tick => {
      assert.ok(tick.label >= 2);
      assert.ok(tick.label + api.YEAR_LABEL_PX <= width - 1, tick.year + ' falls off a ' + width + 'px plot');
    });
    assert.equal(ticks.map(t => String(t.year)).join(','), years.join(','));
    return ticks;
  }

  assert.ok(!data.axis.ticks.includes('2023'));
  assert.ok(!data.axis.ticks.includes('2024'));
  assert.ok(!data.axis.ticks.includes('2025'));
  expectYears(axisEnd - 48, 48, 1250, ['2023', '2024', '2025', '2026']);
  expectYears(axisEnd - 48, 48, 252, ['2023', '2024', '2025', '2026']);
  expectYears(axisStart, 48, 1250, ['1986', '1987', '1988', '1989']);

  const mid = expectYears(2000 * 12 + 6, 48, 1100, ['2000', '2001', '2002', '2003', '2004']);
  assert.equal(mid[0].context, true);
  assert.equal(mid[0].left, null);
  assert.equal(typeof mid[1].left, 'number');

  const sliver = expectYears(1995 * 12 + 6, 48, 252, ['1995', '1996', '1997', '1998', '1999']);
  assert.equal(sliver[0].context, true);

  // Published behavior named a year only when its January was in data.axis.ticks.
  // March 2018–March 2022 holds about four years of quarters and only January 2022 from that list.
  const before2022 = 2018 * 12 + 2;
  const listed = data.axis.ticks.filter(year => {
    const january = Number(year) * 12;
    return january >= before2022 - 0.2 && january <= before2022 + 48 + 0.2;
  });
  assert.deepEqual(listed, ['2022']);
  const scrolled = expectYears(before2022, 48, 1250, ['2018', '2019', '2020', '2021', '2022']);
  assert.equal(scrolled[0].context, true);
  assert.equal(scrolled[0].left, null);
  assert.equal(typeof scrolled.find(tick => String(tick.year) === '2022').left, 'number');
  const scrolledQuarters = api.viewModel(data, Object.assign(api.initialState(data), {
    viewStart: before2022, visibleMonths: 48, trackWidth: 1250, showYears: true
  })).quarters;
  assert.ok(scrolledQuarters.length >= 12);

  const fitted = expectYears(axisStart, span, 1200, labeled(axisStart, span, 1200).map(t => t.year));
  assert.ok(fitted.length > data.axis.ticks.length);
  assert.ok(fitted.length < 2026 - 1986 + 1);
  assert.equal(fitted[0].year, '1986');
  assert.ok(fitted.some(t => t.year === '2026'));
  assert.ok(!fitted.map(t => t.year).includes('1987'));
  const fittedPhone = labeled(axisStart, span, 280);
  assert.ok(fittedPhone.length >= 2 && fittedPhone.length < fitted.length);
  assert.equal(fittedPhone[0].year, '1986');
  assert.ok(!fittedPhone.some(t => t.year === '1987'));

  const zoomed = expectYears(axisEnd - 0.24, 0.24, 1250, ['2026']);
  assert.equal(zoomed[0].context, true);
  assert.equal(zoomed[0].left, null);

  const hidden = labeled(axisEnd - 48, 48, 1250, false);
  assert.equal(hidden.length, 0);
  const off = api.initialState(data);
  off.viewStart = axisEnd - 48;
  off.visibleMonths = 48;
  off.trackWidth = 1250;
  off.showYears = false;
  const model = api.viewModel(data, off);
  assert.ok(model.ticks.length >= 4);
  assert.ok(model.ticks.every(t => t.year === ''));
  assert.equal(model.quarters.length, 0);
  assert.doesNotMatch(api.flatten(model).join('\n'), api.YEAR_RE);
  const onQuarters = api.viewModel(data, Object.assign(api.initialState(data), {
    viewStart: axisEnd - 48, visibleMonths: 48, trackWidth: 1250, showYears: true
  })).quarters.map(q => q.label);
  assert.ok(onQuarters.includes('Q1') && onQuarters.includes('Q4'));
});

test('each block titles the work that belongs on its lane', () => {
  const nicknames = /^(Sports|Viewing|Fan agent|Sessions|Frameworks)$/;
  for (const milestone of data.milestones) {
    assert.ok(milestone.laneCopy, milestone.id);
    const titles = [];
    for (const track of milestone.tracks) {
      const face = milestone.laneCopy[track];
      assert.ok(face && face.title.length >= 24, milestone.id + ' ' + track);
      assert.ok(face.subtitle && face.subtitle.length >= 12, milestone.id + ' ' + track);
      assert.doesNotMatch(face.title + ' ' + face.subtitle, api.YEAR_RE, milestone.id);
      assert.doesNotMatch(face.title + ' ' + face.subtitle, /local\s*(?:&|and)\s*remot/i, milestone.id);
      assert.doesNotMatch(face.title, nicknames, milestone.id);
      titles.push(face.title);
    }
    assert.equal(new Set(titles).size, titles.length, milestone.id);
  }
  const span = api.axisSpanMonths(data);
  const axisEnd = 1986 * 12 + span;
  const state = api.initialState(data);
  state.showYears = true;
  state.viewStart = axisEnd - 48;
  state.visibleMonths = 48;
  state.trackWidth = 1250;
  const bars = api.viewModel(data, state).lanes.flatMap(lane => lane.bars);
  const byId = Object.fromEntries(bars.map(bar => [bar.id, bar]));
  assert.equal(bars.length, 6);
  assert.ok(byId['agentic-authoring']);
  assert.ok(byId['spatial-world']);
  assert.ok(byId['learned-worlds']);
  assert.equal(byId['agentic-authoring'].dashed, false);
  for (const id of ['quintar-renderer', 'quintar-share', 'quintar-agent']) {
    assert.ok(byId[id].showText, id);
    assert.doesNotMatch(byId[id].headline, nicknames);
    assert.ok(byId[id].subtitle);
    assert.ok(byId[id].when);
    assert.ok(byId[id].height >= byId[id].titleLines * 16 + 15);
    assert.match(byId[id].aria, new RegExp(byId[id].headline.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
  assert.equal(new Set(['quintar-renderer', 'quintar-share', 'quintar-agent'].map(id => byId[id].headline)).size, 3);
  const share = data.milestones.find(m => m.id === 'quintar-share');
  const pop = api.popoutLines(data, share, true).join('\n');
  assert.match(pop, /Simultaneous multiuser sports viewing/);
  assert.match(pop, /Quintar/);
  assert.match(pop, new RegExp(share.laneCopy.multidevice.title));
  assert.match(pop, /September 2022/);
  assert.doesNotMatch(api.popoutLines(data, share, false).join('\n'), api.YEAR_RE);
  const sessions = data.milestones.find(m => m.id === 'magic-leap-devices');
  const shared = data.milestones.find(m => m.id === 'niantic-shared');
  assert.notEqual(sessions.laneCopy.multidevice.title, shared.laneCopy.multidevice.title);
  assert.doesNotMatch(sessions.laneCopy.multidevice.title, /^(Sessions|Shared AR)$/);
  assert.doesNotMatch(shared.laneCopy.multidevice.title, /^(Sessions|Shared AR)$/);
  assert.equal(sessions.org === shared.org, false);
  assert.equal(data.questions.some(q => q.id === 'q-shared-session'), false);
  assert.match(data.revisions.map(r => r.label).join('\n'), /kept Magic Leap and Niantic as separate concepts/);
  assert.doesNotMatch(html, /b\.title\s*=\s*bar\.aria/);
  const limb = data.milestones.find(m => m.id === 'prosthetic');
  assert.notEqual(limb.laneCopy.compute.title, limb.laneCopy.control.title);
  assert.match(api.popoutLines(data, limb, true).join('\n'), /10 mW/);

  const narrow = api.initialState(data);
  narrow.viewStart = 1990 * 12 + 3;
  narrow.visibleMonths = 48;
  narrow.trackWidth = 220;
  const hughes = api.viewModel(data, narrow).lanes.flatMap(lane => lane.bars).find(bar => bar.id === 'hughes-videodisc');
  assert.ok(hughes);
  assert.equal(hughes.showText, false);
  assert.match(hughes.aria, /videodisc/);
  assert.equal(hughes.height, api.BAR_H);

  const wide = api.initialState(data);
  wide.viewStart = 1990 * 12;
  wide.visibleMonths = 48;
  wide.trackWidth = 900;
  const shown = api.viewModel(data, wide).lanes.flatMap(lane => lane.bars).find(bar => bar.id === 'hughes-videodisc');
  assert.equal(shown.showText, true);
  assert.ok(shown.titleLines >= 1);
  assert.ok(shown.height > 52);
  const agentic = data.milestones.find(m => m.id === 'agentic-authoring');
  const fan = data.milestones.find(m => m.id === 'quintar-agent');
  assert.equal(data.axis.now, '2026-12');
  assert.equal(data.axis.end, '2026-12');
  assert.equal(agentic.placement, 'axis');
  assert.equal(agentic.start, '2026-10');
  assert.equal(agentic.end, '2026-12');
  assert.equal(agentic.current, false);
  assert.equal(agentic.dateSource, 'richard');
  assert.equal(agentic.employerId, '');
  assert.equal(agentic.org, '');
  assert.equal(agentic.thread, 'agentic-authoring');
  assert.notEqual(agentic.thread, fan.thread);
  assert.deepEqual(agentic.tracks, ['authoring']);
  assert.deepEqual(agentic.evidence, ['confirmed-by-richard']);
  assert.equal(agentic.caveats[0], 'Current work, described in generic form. Not a shipped claim. The split from the fan-question bar stays tentative until Richard confirms.');
  assert.doesNotMatch(agentic.caveats.join('\n'), /off the axis|start month/);
  assert.deepEqual(agentic.sources, [
    "Richard's description of his current work, 12 December 2026",
    "Richard's approved generic summary, 18 December 2026, covering October–December 2026"
  ]);
  assert.equal(agentic.laneCopy.authoring.title, 'No-code spatial scenes, with the person and the agent holding intent');
  assert.match(agentic.summary, /Agentic-first, no-code spatial authoring/);
  assert.match(agentic.summary, /never makes a design decision on its own/);
  assert.match(agentic.summary, /validates, answers, guides, captures data, and enforces guard-rails/);
  assert.match(agentic.summary, /readable notation/);
  assert.match(agentic.summary, /cross-platform player/);
  assert.match(agentic.summary, /MCP is tuned so it stays effective across different levels of agents/);
  assert.match(agentic.detail.join('\n'), /shared string table/);
  assert.match(agentic.detail.join('\n'), /edited and refreshed as data/);
  assert.match(agentic.detail.join('\n'), /loads unchanged across clients/);
  assert.match(agentic.detail.join('\n'), /shared API, a reference application, and a lightweight runtime shell/);
  assert.match(agentic.detail.join('\n'), /desktop, mobile, a mixed-reality headset, and AR glasses/);
  assert.match(agentic.detail.join('\n'), /Time-series caching separates data arrival from the render clock/);
  assert.match(agentic.detail.join('\n'), /Generic 3D overlay renderers and camera-pose alignment/);
  assert.match(agentic.detail.join('\n'), /covers authoring, not fan questions/);
  assert.match(agentic.detail.join('\n'), /That split is tentative/);
  assert.match(fan.detail.join('\n'), /That split is tentative/);
  assert.match(fan.detail.join('\n'), /spatial-authoring bar/);
  const agenticStory = [
    agentic.title,
    agentic.summary,
    agentic.detail.join('\n'),
    agentic.caveats.join('\n'),
    agentic.sources.join('\n'),
    agentic.laneCopy.authoring.title,
    agentic.laneCopy.authoring.subtitle,
    agentic.org,
    agentic.employerId
  ].join('\n');
  assert.doesNotMatch(agenticStory, /Quintar|Zebra|\bSnap\b|SPECS/);
  assert.doesNotMatch([
    agentic.title,
    agentic.summary,
    agentic.detail.join('\n'),
    agentic.laneCopy.authoring.title,
    agentic.laneCopy.authoring.subtitle
  ].join('\n'), api.YEAR_RE);
  assert.doesNotMatch([
    agentic.title,
    agentic.summary,
    agentic.detail.join('\n'),
    agentic.laneCopy.authoring.title,
    agentic.laneCopy.authoring.subtitle
  ].join('\n'), /\b(shipped|delivered|launch)\b/i);
  assert.equal(api.formatSpan(agentic, true), 'October 2026 – December 2026');
  const authoringBars = api.viewModel(data, state).lanes.find(lane => lane.id === 'authoring').bars;
  const fanBar = authoringBars.find(bar => bar.id === 'quintar-agent');
  const agenticBar = authoringBars.find(bar => bar.id === 'agentic-authoring');
  assert.ok(fanBar && agenticBar);
  assert.notEqual(fanBar.row, agenticBar.row);
  assert.equal(fanBar.row === agenticBar.row &&
    fanBar.left < agenticBar.left + agenticBar.width - 0.5 &&
    agenticBar.left < fanBar.left + fanBar.width - 0.5, false);
  assert.equal(api.viewModel(data, state).undated.some(card => card.id === 'agentic-authoring'), false);
  assert.equal(agenticBar.headline, agentic.laneCopy.authoring.title);
  assert.doesNotMatch(agenticBar.headline, /Agentic authoring pipelines/);
  const agenticQuestion = data.questions.find(q => q.id === 'q-agentic');
  assert.equal(agenticQuestion.priority, 12);
  assert.equal(agenticQuestion.ask, 'Two different agent stories');
  assert.deepEqual(agenticQuestion.refs, ['quintar-agent', 'agentic-authoring']);
  assert.equal(agenticQuestion.prompt, 'The authoring system is agentic and no-code: the person and the agent hold intent, and a deterministic layer validates and guides without designing. The draft treats that system as a separate thread from the fan-question agent. Is that split right?');
  assert.doesNotMatch(agenticQuestion.prompt, /when did the authoring work start|start month|onto the axis/);
  assert.equal(agenticQuestion.datedNote, 'Approved window: October 2026 – December 2026. The bar is on the axis for that window.');
  assert.doesNotMatch(agenticQuestion.prompt + agenticQuestion.datedNote, /Quintar|Zebra|\bSnap\b|SPECS/);
  assert.match(data.tracks.find(t => t.id === 'authoring').blurb, /Agentic authoring is confirmed current work/);
  assert.match(data.tracks.find(t => t.id === 'authoring').blurb, /sits on the axis for the window Richard approved/);
  assert.doesNotMatch(data.tracks.find(t => t.id === 'authoring').blurb, /stays off the axis/);
  assert.match(data.tracks.find(t => t.id === 'authoring').blurb, /Forza is the same project/);
  const agenticOn = api.initialState(data);
  agenticOn.selected = 'agentic-authoring';
  agenticOn.showYears = false;
  const agenticHiddenModel = api.viewModel(data, agenticOn);
  const agenticHidden = agenticHiddenModel.detail.join('\n');
  assert.doesNotMatch(agenticHidden, api.YEAR_RE);
  assert.match(agenticHidden, /Richard's description of his current work, 12 December/);
  assert.match(agenticHidden, /Richard's approved generic summary, 18 December, covering October–December/);
  assert.match(agenticHidden, /Open question: Two different agent stories/);
  assert.equal(agenticHiddenModel.chips.length, 1);
  assert.equal(agenticHiddenModel.chips[0], 'Richard');
  agenticOn.showYears = true;
  const agenticShown = api.viewModel(data, agenticOn).detail.join('\n');
  assert.match(agenticShown, /Richard's description of his current work, 12 December 2026/);
  assert.match(agenticShown, /Richard's approved generic summary, 18 December 2026, covering October–December 2026/);
  assert.match(agenticShown, /October 2026 – December 2026/);
  assert.match(api.popoutLines(data, agentic, true).join('\n'), /October 2026 – December 2026/);
  assert.doesNotMatch(api.popoutLines(data, agentic, false).join('\n'), api.YEAR_RE);
});

test('each employer has a sourced mark or a plain name, never a made-up logo', () => {
  const provenance = JSON.parse(fs.readFileSync(path.join(__dirname, 'brands/provenance.json'), 'utf8'));
  const employers = new Set(data.employers.map(e => e.id));
  assert.deepEqual(new Set(Object.keys(data.brands)), employers);
  for (const milestone of data.milestones) {
    if (milestone.placement !== 'axis') continue;
    if (!milestone.employerId) {
      assert.ok(['agentic-authoring', 'spatial-world', 'learned-worlds'].includes(milestone.id), milestone.id);
      assert.equal(milestone.org, '');
      continue;
    }
    assert.ok(data.brands[milestone.employerId], milestone.id);
  }
  for (const [id, brand] of Object.entries(data.brands)) {
    assert.ok(brand.label && !api.YEAR_RE.test(brand.label), id);
    if (!brand.logo) {
      assert.ok(provenance.namesOnly[id], id + ' needs a written reason for the plain name');
      continue;
    }
    assert.equal(brand.logo.includes('..'), false);
    const file = path.join(__dirname, brand.logo);
    assert.equal(fs.existsSync(file), true, brand.logo);
    if (file.endsWith('.svg')) assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /<script/i);
    const record = provenance[path.basename(brand.logo)];
    assert.ok(record && record.source.startsWith('https://'), brand.logo);
  }
  assert.equal(data.brands.ms1.logo, data.brands.ms2.logo);
  assert.match(data.brands.ms1.logo, /microsoft-wordmark\.svg$/);
  assert.match(data.brands.amazon.logo, /amazon-wordmark\.svg$/);
  assert.match(data.brands['magic-leap'].logo, /magic-leap\.svg$/);
  assert.match(data.brands.quintar.logo, /quintar\.svg$/);
  assert.match(data.brands.margrave.logo, /margrave-publisher\.png$/);
  assert.match(data.brands.niantic.logo, /niantic-icon\.png$/);
  assert.doesNotMatch(html, /niantic-logo\.svg|Scopely|SCOPELY/);
  assert.match(data.brands.daqri.logo, /daqri\.svg$/);
  assert.match(data.brands.nada.logo, /nada\.png$/);
  assert.equal(fs.statSync(path.join(__dirname, 'brands/margrave-publisher.png')).size, 50241);
  assert.equal(data.brands.hughes.logo || '', '');
  assert.equal(data.brands.hughes.label, 'Hughes Associates');
  assert.doesNotMatch(html, /hughes-aircraft|Hughes Aircraft|jensen-hughes|Jensen Hughes/);
  for (const id of ['zenith', 'ace', 'lcc', 'ifusion', 'spc', 'new-resolutions', 'online-resources']) {
    assert.equal(data.brands[id].logo || '', '');
  }
  const span = api.axisSpanMonths(data);
  const axisEnd = 1986 * 12 + span;
  const state = api.initialState(data);
  state.viewStart = axisEnd - 48;
  state.visibleMonths = 48;
  state.trackWidth = 1250;
  const bars = api.viewModel(data, state).lanes.flatMap(lane => lane.bars);
  for (const bar of bars) {
    if (bar.id === 'agentic-authoring' || bar.id === 'spatial-world' || bar.id === 'learned-worlds') {
      assert.equal(bar.brand, null);
      continue;
    }
    assert.equal(bar.brand.label, 'Quintar');
    assert.match(bar.brand.logo, /quintar\.svg$/);
    assert.ok(bar.headline.length > bar.brand.label.length);
  }
  const early = api.initialState(data);
  early.viewStart = 2007 * 12;
  early.visibleMonths = 48;
  early.trackWidth = 1250;
  const amazon = api.viewModel(data, early).lanes.flatMap(lane => lane.bars).find(bar => bar.id === 'kindle-api');
  assert.equal(amazon.brand.logo, 'brands/amazon-wordmark.svg');
  const narrow = api.initialState(data);
  narrow.viewStart = 1990 * 12 + 3;
  narrow.visibleMonths = 48;
  narrow.trackWidth = 220;
  const hughes = api.viewModel(data, narrow).lanes.flatMap(lane => lane.bars).find(bar => bar.id === 'hughes-videodisc');
  assert.equal(hughes.brand, null);
  assert.equal(hughes.showText, false);
});

test('lane height stays fixed while close bars are only drawn apart', () => {
  const span = api.axisSpanMonths(data);
  const axisStart = 1986 * 12;
  const axisEnd = axisStart + span;
  function heights(viewStart) {
    const state = api.initialState(data);
    state.viewStart = viewStart;
    state.visibleMonths = 48;
    state.trackWidth = 1250;
    const lanes = api.viewModel(data, state).lanes;
    return Object.fromEntries(lanes.map(lane => [lane.id, lane.height]));
  }
  const latest = heights(axisEnd - 48);
  const dense = heights(1990 * 12);
  const mid = heights(2008 * 12);
  assert.deepEqual(latest, dense);
  assert.deepEqual(dense, mid);
  assert.ok(latest.authoring >= latest.compute);
  const hughes = data.milestones.find(m => m.id === 'hughes-videodisc');
  const state = api.initialState(data);
  state.showYears = true;
  state.viewStart = 1990 * 12;
  state.visibleMonths = 48;
  state.trackWidth = 1400;
  const bars = api.viewModel(data, state).lanes.find(lane => lane.id === 'authoring').bars;
  const disc = bars.find(bar => bar.id === 'hughes-videodisc');
  const fire = bars.find(bar => bar.id === 'hughes-3d');
  assert.equal(disc.when, api.formatSpan(hughes, true));
  assert.equal(hughes.start, '1990-04');
  assert.equal(hughes.end, '1991-03');
  assert.ok(disc.row !== fire.row);
  const nudged = bars.filter(bar => bar.nudged);
  nudged.forEach(bar => {
    const source = data.milestones.find(m => m.id === bar.id);
    assert.equal(bar.when, api.formatSpan(source, true));
    assert.match(bar.aria, /source date/);
  });
});

test('a wheel over the open popout still pans and pinches the chart', () => {
  assert.equal(api.chartWheelAction(240, 0, false, false), 'pan');
  assert.equal(api.chartWheelAction(4, 80, false, false), 'pan');
  assert.equal(api.chartWheelAction(0, 80, false, false), 'page');
  assert.equal(api.chartWheelAction(0, -40, true, false), 'zoom');
  assert.equal(api.chartWheelAction(2, 90, false, true), 'pan');
  assert.match(html, /addEventListener\("wheel", function \(event\) \{[\s\S]*chartGestureTarget\(event\.target\)[\s\S]*capture: true/);
  assert.match(html, /el\.closest\("#popout"\)/);
  assert.doesNotMatch(html, /board\.addEventListener\("wheel"/);
  const popListeners = html.match(/popoutEl\.addEventListener\("touchmove"/g) || [];
  assert.equal(popListeners.length, 1);
  assert.match(html, /function popoutAllowed\(\)/);
  assert.match(html, /innerWidth >= 800 && !usingTouch/);
  assert.match(html, /hidePop\(\);\s*var filter = event\.target\.closest\("\[data-track\]"\)/);
});

test('the page is an unlisted internal draft and is not in the public catalog', () => {
  assert.match(html, /<meta name="robots" content="noindex, nofollow">/);
  assert.match(html, /Internal working draft/);
  assert.match(html, /not access-controlled/);
  assert.match(html, /Unlisted/);
  const publicFiles = [
    'index.html',
    'shared/data/experiments.json',
    'features.json',
    'experiments/index.html'
  ];
  for (const rel of publicFiles) {
    const file = path.join(root, rel);
    if (!fs.existsSync(file)) continue;
    const body = fs.readFileSync(file, 'utf8');
    assert.equal(body.includes('internal/expertise-timeline'), false, rel);
  }
  assert.doesNotMatch(html, /mailto:|@[a-z0-9.-]+\.[a-z]{2,}/i);
  const labels = data.sources.map(s => s.url).filter(Boolean);
  for (const url of [
    'https://github.com/richoncode/portfolio',
    'https://richoncode.github.io/portfolio/',
    'https://richoncode.github.io/portfolio/assets/archive/interaction-timeline.html',
    'https://patents.google.com/patent/US6677962B1',
    'https://patents.google.com/patent/US7606375',
    'https://patents.google.com/patent/US9162144B2/en',
    'https://patents.google.com/patent/US8843649B2/en'
  ]) {
    assert.ok(labels.includes(url), url);
  }
});

test('the fifth lane traces world models from physical simulation to learned models', () => {
  assert.equal(data.tracks.length, 5);
  assert.equal(data.tracks[4].id, 'worldmodels');
  assert.equal(data.tracks[4].name, 'World models & physical simulation');
  assert.equal(data.tracks[4].short, 'Worlds');
  assert.match(data.tracks[4].blurb, /deterministic acoustic world models/);
  assert.match(data.tracks[4].blurb, /learned neural world models/);
  assert.match(data.tracks[4].blurb, /Magic Leap and Niantic stay separate/);
  assert.match(data.intro, /Five lanes/);
  assert.match(data.keys, /1 to 5 lanes/);
  assert.equal(data.timelineHeading, 'Five lanes');
  assert.match(html, /data-track="worldmodels"/);
  assert.match(html, /--lane-world-bg/);
  assert.match(html, /key <= "5"/);
  assert.match(html, /<html lang="en" data-theme="dark">/);
  assert.match(html, /id="toggle-years" aria-pressed="false"/);
  assert.match(html, /<meta name="robots" content="noindex, nofollow">/);

  const ids = [
    'hughes-world',
    'forza-world',
    'daqri-world',
    'magic-leap-world',
    'niantic-world',
    'spatial-world',
    'learned-worlds'
  ];
  for (const id of ids) {
    const milestone = byId(id);
    assert.ok(milestone, id);
    assert.deepEqual(milestone.tracks, ['worldmodels']);
    assert.equal(milestone.placement, 'axis');
    assert.ok(milestone.laneCopy.worldmodels.title.length >= 24, id);
    assert.doesNotMatch(milestone.laneCopy.worldmodels.title, /^(Sports|Viewing|Fan agent|Sessions|Frameworks|Fire world|Track acoustics|Factory map|Mapped space|World mesh|Declarative worlds|Learned models)$/);
  }

  const hughes = byId('hughes-world');
  assert.equal(hughes.thread, 'hughes-3d');
  assert.notEqual(hughes.thread, byId('hughes-videodisc').thread);
  assert.equal(hughes.start, '1990-04');
  assert.equal(hughes.end, '1991-03');
  assert.equal(hughes.dateStatus, 'tentative');
  assert.equal(hughes.employerId, 'hughes');
  assert.match(hughes.laneCopy.worldmodels.title, /Interactive 3D fire and environment simulation/);
  assert.match(hughes.summary, /spatial map over a three-dimensional fire scene/);

  const forza = byId('forza-world');
  assert.equal(forza.thread, 'forza');
  assert.equal(forza.start, byId('forza').start);
  assert.equal(forza.end, byId('forza').end);
  assert.equal(forza.employerId, 'ms1');
  assert.match(forza.summary, /deterministic acoustic world model/);
  assert.match(forza.summary, /not a learned neural model/);
  assert.match(forza.detail.join('\n'), /I3DL2 reverberation parameters from 3D game world mesh/);
  assert.match(forza.detail.join('\n'), /physics-based simulation of car and engine sounds/);
  assert.match(forza.detail.join('\n'), /US 7,606,375/);
  assert.match(forza.detail.join('\n'), /Audio Anecdotes III/);
  assert.match(forza.detail.join('\n'), /Generation tools built each track's acoustic model/);
  assert.match(forza.detail.join('\n'), /Audit and QA tools checked that model/);
  assert.match(forza.detail.join('\n'), /generate-then-verify loop/);
  assert.match(forza.sources.join('\n'), /Published application for automatically generating world environmental reverberation/);
  assert.doesNotMatch(forza.sources.join('\n'), /2006\/0075885/);
  assert.match(forza.summary, /This is not a learned neural model/);
  assert.doesNotMatch(forza.laneCopy.worldmodels.title, /neural/);

  const daqri = byId('daqri-world');
  assert.equal(daqri.thread, 'daqri');
  assert.equal(daqri.start, '2015-03');
  assert.equal(daqri.end, '2016-06');
  assert.match(daqri.summary, /Live physical industrial environments and sensor feeds/);
  assert.match(daqri.detail.join('\n'), /VPS spatial mapping/);
  assert.match(daqri.caveats.join('\n'), /CAD registration is the requested reading/);

  const leap = byId('magic-leap-world');
  const niantic = byId('niantic-world');
  assert.equal(leap.thread, 'magic-leap');
  assert.equal(niantic.thread, 'niantic');
  assert.notEqual(leap.thread, niantic.thread);
  assert.notEqual(leap.org, niantic.org);
  assert.notEqual(leap.laneCopy.worldmodels.title, niantic.laneCopy.worldmodels.title);
  assert.match(leap.laneCopy.worldmodels.title, /mapped real-world spatial representation/);
  assert.match(niantic.laneCopy.worldmodels.title, /meshing, mapping, and persistent shared localization/);
  assert.match(leap.summary, /separate concept from the later planetary-scale kit/);
  assert.match(niantic.summary, /separate concept from the earlier mapped-space work/);
  assert.match(niantic.detail.join('\n'), /meshing, depth, and semantic segmentation/);
  assert.match(data.revisions.map(r => r.label).join('\n'), /Magic Leap and Niantic stay separate/);

  const spatial = byId('spatial-world');
  assert.equal(spatial.thread, 'agentic-authoring');
  assert.equal(spatial.start, '2026-10');
  assert.equal(spatial.end, '2026-12');
  assert.equal(spatial.employerId, '');
  assert.equal(spatial.org, '');
  assert.equal(spatial.dateSource, 'richard');
  assert.match(spatial.summary, /Declarative spatial world representations rendered across AR, video, and 3D world models/);
  assert.match(spatial.summary, /agentic authoring and a deterministic validation and guardrail layer/);
  assert.match(spatial.detail.join('\n'), /never makes a design decision on its own/);
  assert.match(spatial.caveats.join('\n'), /Not a shipped claim/);

  const learned = byId('learned-worlds');
  assert.equal(learned.thread, 'learned-worlds');
  assert.equal(learned.start, '2026-06');
  assert.equal(learned.end, '2026-10');
  assert.equal(learned.dateStatus, 'portfolio-documented');
  assert.equal(learned.dateSource, 'project');
  assert.equal(learned.employerId, '');
  assert.deepEqual(learned.evidence, ['confirmed-by-richard', 'portfolio-documented']);
  assert.equal(learned.evidence.includes('tentative-date'), false);
  assert.match(learned.summary, /LeWorldModel|latent-space world-model reproductions/);
  assert.match(learned.summary, /physics-to-audio fire and race demos/);
  assert.match(learned.detail.join('\n'), /LeWorldModel baselines that plan in latent space/);
  assert.match(learned.detail.join('\n'), /FireSim Audio/);
  assert.match(learned.detail.join('\n'), /Spatial F1/);
  assert.match(learned.detail.join('\n'), /substantiated from this repository's commit history/);
  assert.match(learned.detail.join('\n'), /JEPA reproduction lab/);
  assert.match(learned.caveats.join('\n'), /Not a shipped-product claim/);
  assert.match(learned.caveats.join('\n'), /Browser reproductions and demos/);
  assert.match(learned.caveats.join('\n'), /commit history/);
  assert.match(learned.sources.join('\n'), /Commit history in this repository/);
  assert.doesNotMatch(learned.detail.join('\n'), /best guess|A question asks which months/);
  assert.doesNotMatch([learned.detail.join('\n'), learned.caveats.join('\n'), learned.sources.join('\n')].join('\n'), /learning-jepa|firefighter-simulator/);

  const worldStory = ids.map(id => {
    const m = byId(id);
    return [m.title, m.summary, m.short, m.org, m.detail.join('\n'), m.caveats.join('\n'), m.sources.join('\n'), m.laneCopy.worldmodels.title, m.laneCopy.worldmodels.subtitle].join('\n');
  }).join('\n');
  assert.doesNotMatch(worldStory, /Quintar|Zebra|Snap SPECS|Tennis Rally/);
  assert.doesNotMatch(html, /Tennis Rally|Snap SPECS|\bZebra\b/);
  assert.doesNotMatch(data.intro + data.tracks[4].blurb, /25\+|since 1986/);

  const toolQ = data.questions.find(q => q.id === 'q-forza-acoustic-tools');
  const cadQ = data.questions.find(q => q.id === 'q-daqri-cad');
  const meshQ = data.questions.find(q => q.id === 'q-magic-leap-mesh');
  const dateQ = data.answered.find(q => q.id === 'q-learned-world-dates');
  assert.equal(toolQ.priority, 17);
  assert.equal(cadQ.priority, 18);
  assert.equal(meshQ.priority, 19);
  assert.equal(data.questions.some(q => q.id === 'q-learned-world-dates'), false);
  assert.ok(dateQ);
  assert.equal(dateQ.status, 'answered');
  assert.deepEqual(toolQ.refs, ['forza-world', 'forza']);
  assert.deepEqual(cadQ.refs, ['daqri-world', 'daqri']);
  assert.ok(meshQ.refs.includes('magic-leap-world') && meshQ.refs.includes('niantic-world'));
  assert.deepEqual(dateQ.refs, ['learned-worlds']);
  assert.match(toolQ.prompt, /generation tools/);
  assert.match(toolQ.prompt, /audit or QA tools/);
  assert.match(cadQ.prompt, /customer CAD/);
  assert.match(meshQ.prompt, /Keep that answer separate from the later kit/);
  assert.match(dateQ.resolution, /commit history substantiates the span/);
  assert.match(dateQ.resolution, /JEPA reproduction lab/);
  assert.match(dateQ.resolution, /FireSim Audio/);
  assert.match(dateQ.resolution, /Spatial F1/);
  assert.match(dateQ.resolution, /bar is now solid/);
  assert.match(dateQ.datedNote, /JEPA reproduction lab: June 2026/);
  assert.match(dateQ.datedNote, /FireSim Audio: October 2026/);
  assert.match(dateQ.datedNote, /Spatial F1: October 2026/);
  assert.doesNotMatch(dateQ.ask + dateQ.prompt + dateQ.resolution, api.YEAR_RE);
  assert.doesNotMatch([toolQ, cadQ, meshQ].map(q => q.prompt + q.ask).join('\n') + dateQ.prompt + dateQ.ask + dateQ.resolution, /Quintar|Zebra|Snap SPECS|Tennis Rally/);

  const worldRevision = data.revisions.find(r => r.whenLabel === '19 December 2026');
  assert.ok(worldRevision);
  assert.match(worldRevision.label, /fifth lane/);
  assert.match(worldRevision.label, /deterministic track acoustic world model/);
  assert.match(worldRevision.label, /Magic Leap and Niantic stay separate/);
  assert.doesNotMatch(worldRevision.label, /Quintar|Zebra|Snap SPECS|Tennis Rally/);
  assert.doesNotMatch(worldRevision.label, api.YEAR_RE);
  const datesRevision = data.revisions.find(r => r.whenLabel === '22 December 2026');
  assert.ok(datesRevision);
  assert.match(datesRevision.label, /learned-model bar is now solid/);
  assert.match(datesRevision.label, /commit history substantiates the span/);
  assert.match(datesRevision.label, /JEPA reproduction lab/);
  assert.match(datesRevision.label, /FireSim Audio/);
  assert.match(datesRevision.label, /Spatial F1/);
  assert.match(datesRevision.label, /not a shipped-product claim/);
  assert.match(datesRevision.label, /question about those months is answered/);
  assert.doesNotMatch(datesRevision.label, /Quintar|Zebra|Snap SPECS|Tennis Rally/);
  assert.doesNotMatch(datesRevision.label, api.YEAR_RE);

  const hidden = api.initialState(data);
  hidden.showYears = false;
  hidden.selected = 'forza-world';
  const hiddenModel = api.viewModel(data, hidden);
  assert.equal(hiddenModel.lanes.length, 5);
  assert.equal(hiddenModel.lanes[4].id, 'worldmodels');
  assert.doesNotMatch(api.flatten(hiddenModel).join('\n'), api.YEAR_RE);
  assert.doesNotMatch(hiddenModel.detail.join('\n'), api.YEAR_RE);
  assert.match(hiddenModel.detail.join('\n'), /Open question: Forza acoustic generation and audit tools/);
  assert.match(hiddenModel.connection, /Same story/);
  assert.match(hiddenModel.connection, /Console audio, physics, and streaming/);
  assert.doesNotMatch(api.popoutLines(data, forza, false).join('\n'), api.YEAR_RE);
  assert.match(api.popoutLines(data, forza, true).join('\n'), /Microsoft/);
  assert.match(api.popoutLines(data, forza, true).join('\n'), /Published application for automatically generating world environmental reverberation/);
  assert.doesNotMatch(api.popoutLines(data, forza, false).join('\n'), /75885|2006\/0075885/);
  assert.match(toolQ.datedNote, /US 2006\/0075885/);
  assert.match(api.popoutLines(data, leap, true).join('\n'), /Magic Leap/);
  assert.match(api.popoutLines(data, niantic, true).join('\n'), /Niantic/);
  assert.doesNotMatch(api.popoutLines(data, spatial, true).join('\n'), /Quintar|Zebra|Snap SPECS|Tennis Rally/);
  assert.doesNotMatch(api.popoutLines(data, learned, false).join('\n'), api.YEAR_RE);
  hidden.selected = 'learned-worlds';
  const learnedHidden = api.viewModel(data, hidden);
  assert.match(learnedHidden.detail.join('\n'), /Answered question: Browser world-model months/);
  assert.doesNotMatch(learnedHidden.detail.join('\n'), /Open question: Browser world-model months/);
  assert.doesNotMatch(learnedHidden.detail.join('\n'), api.YEAR_RE);
  assert.ok(learnedHidden.chips.includes('Richard'));
  assert.ok(learnedHidden.chips.includes('Portfolio'));
  assert.equal(learnedHidden.chips.includes('Date is a guess'), false);
  hidden.showYears = true;
  const learnedShown = api.viewModel(data, hidden).detail.join('\n');
  assert.match(learnedShown, /June 2026/);
  assert.match(learnedShown, /October 2026/);
  hidden.showYears = false;
  const answeredCard = api.viewModel(data, api.initialState(data)).answered.map(q => q.ask + '\n' + q.prompt + '\n' + q.resolution).join('\n');
  assert.match(answeredCard, /Answered\. Browser world-model months/);
  assert.match(answeredCard, /bar is now solid/);

  const span = api.axisSpanMonths(data);
  const axisEnd = 1986 * 12 + span;
  const latest = api.initialState(data);
  latest.showYears = true;
  latest.viewStart = axisEnd - 48;
  latest.visibleMonths = 48;
  latest.trackWidth = 1250;
  const latestBars = api.viewModel(data, latest).lanes.find(lane => lane.id === 'worldmodels').bars;
  const spatialBar = latestBars.find(bar => bar.id === 'spatial-world');
  const learnedBar = latestBars.find(bar => bar.id === 'learned-worlds');
  assert.ok(spatialBar && learnedBar);
  assert.equal(spatialBar.headline, spatial.laneCopy.worldmodels.title);
  assert.equal(learnedBar.headline, learned.laneCopy.worldmodels.title);
  assert.equal(learnedBar.dashed, false);
  assert.equal(spatialBar.dashed, false);
  assert.notEqual(spatialBar.row, learnedBar.row);
  assert.equal(spatialBar.showText, true);
  assert.equal(learnedBar.showText, true);
  assert.equal(spatialBar.brand, null);
  assert.equal(learnedBar.brand, null);

  const mid = api.initialState(data);
  mid.showYears = true;
  mid.viewStart = 2017 * 12;
  mid.visibleMonths = 72;
  mid.trackWidth = 1800;
  const midBars = api.viewModel(data, mid).lanes.find(lane => lane.id === 'worldmodels').bars;
  const leapBar = midBars.find(bar => bar.id === 'magic-leap-world');
  const nianticBar = midBars.find(bar => bar.id === 'niantic-world');
  assert.ok(leapBar && nianticBar);
  assert.equal(leapBar.brand.label, 'Magic Leap');
  assert.equal(nianticBar.brand.label, 'Niantic');
  function overlaps(a, b) {
    return a.row === b.row && a.left < b.left + b.width - 0.5 && b.left < a.left + a.width - 0.5;
  }
  assert.equal(overlaps(leapBar, nianticBar), false);

  const forzaView = api.initialState(data);
  forzaView.showYears = true;
  forzaView.viewStart = 2002 * 12;
  forzaView.visibleMonths = 48;
  forzaView.trackWidth = 1400;
  const forzaBar = api.viewModel(data, forzaView).lanes.find(lane => lane.id === 'worldmodels').bars.find(bar => bar.id === 'forza-world');
  assert.ok(forzaBar);
  assert.equal(forzaBar.headline, forza.laneCopy.worldmodels.title);
  assert.equal(forzaBar.brand.label, 'Microsoft');
  assert.equal(forzaBar.dashed, false);

  hidden.selected = 'magic-leap-world';
  const related = api.viewModel(data, hidden);
  assert.match(related.connection, /Same story/);
  assert.match(related.connection, /Shared spatial sessions and companions|Spatial collaboration frameworks/);
  hidden.selected = 'niantic-world';
  assert.doesNotMatch(api.viewModel(data, hidden).connection, /Magic Leap/);
});

test('narrow portrait view keeps visible bars wide enough for readable titles', () => {
  assert.equal(api.defaultScaleForTrack(1090), 1);
  assert.equal(api.defaultScaleForTrack(api.DESKTOP_TRACK_PX), 1);
  const phonePlot = 290;
  const scale = api.defaultScaleForTrack(phonePlot);
  assert.ok(scale > 1, 'phone default zooms in from the 4 year desktop view');
  const visible = api.WINDOW_MONTHS / scale;
  assert.ok(visible < 8, 'phone default shows a short readable window');
  const threeMonthPx = phonePlot * 3 / visible;
  assert.ok(threeMonthPx >= api.MIN_READABLE_BAR_PX - 0.5, 'a 3 month bar stays wide on a 390px phone');

  const axisEnd = 1986 * 12 + api.axisSpanMonths(data);
  function barsAt(viewStart) {
    const state = api.initialState(data);
    state.viewStart = viewStart;
    state.visibleMonths = visible;
    state.trackWidth = phonePlot;
    state.scale = scale;
    return api.viewModel(data, state).lanes.flatMap(lane => lane.bars);
  }
  function assertReadable(bars, label) {
    const readable = bars.filter(bar => bar.width >= 72);
    assert.ok(readable.length >= 1, label + ' has readable-width bars');
    for (const bar of readable) {
      assert.equal(bar.showText, true, label + ' ' + bar.id + ' hid its title');
      assert.ok(bar.headline && bar.headline.length >= 24, label + ' ' + bar.id);
      assert.ok(bar.titleLines >= 1, label + ' ' + bar.id + ' title lines');
      const clipped = bar.left < 0.5 || bar.left + bar.width > phonePlot - 0.5;
      assert.ok(bar.width >= api.MIN_READABLE_BAR_PX - 1 || bar.width >= phonePlot - 1 || clipped, label + ' ' + bar.id + ' width ' + bar.width);
      const inner = Math.max(16, bar.width - 16);
      const perLine = Math.max(6, Math.floor(inner / 7.1));
      const capacity = perLine * bar.titleLines;
      assert.ok(
        capacity >= Math.min(bar.headline.length, perLine * 3),
        label + ' ' + bar.id + ' can show a readable title, capacity ' + capacity
      );
      assert.doesNotMatch(bar.headline, /^(Live|A VR)$/);
    }
  }

  assertReadable(barsAt(axisEnd - visible), 'latest');
  assertReadable(barsAt(2016 * 12 + 5), '2016');
  assertReadable(barsAt(2015 * 12 + 2), '2015');
  assertReadable(barsAt(1990 * 12 + 3), '1990');
  assertReadable(barsAt(1996 * 12 + 8), '1996');

  const latest = barsAt(axisEnd - visible);
  const shortLatest = latest.filter(bar => bar.id === 'agentic-authoring' || bar.id === 'spatial-world');
  assert.equal(shortLatest.length, 2, 'latest window includes the short current bars');
  shortLatest.forEach(bar => {
    assert.ok(bar.width >= api.MIN_READABLE_BAR_PX - 1, bar.id + ' short bar width ' + bar.width);
    assert.equal(bar.showText, true);
    assert.ok(bar.titleLines >= 2, bar.id + ' wraps its title');
  });
  const history = barsAt(2016 * 12 + 5);
  const vrPiece = history.find(bar => bar.id === 'margrave' && bar.headline.indexOf('VR piece') !== -1);
  assert.ok(vrPiece);
  assert.equal(vrPiece.showText, true);
  assert.ok(vrPiece.titleLines >= 2);
  const factory = barsAt(2015 * 12 + 2).find(bar => bar.id === 'daqri-world');
  assert.ok(factory);
  assert.equal(factory.showText, true);
  assert.ok(factory.headline.indexOf('Live factory') === 0);
  assert.ok(factory.titleLines >= 2);

  const squeezed = api.initialState(data);
  squeezed.viewStart = axisEnd - 48;
  squeezed.visibleMonths = 48;
  squeezed.trackWidth = phonePlot;
  const squeezedBars = api.viewModel(data, squeezed).lanes.flatMap(lane => lane.bars);
  assert.ok(squeezedBars.some(bar => !bar.showText || bar.width < 72), 'the old 4 year phone squeeze is what made bars unreadable');

  assert.match(html, /--label-w:\s*74px/);
  assert.match(html, /#year-status, #theme-status \{ display: none; \}/);
  assert.match(html, /defaultScaleForTrack/);
});

test('device-pairing is substantiated from US 9,162,144 B2 and stays off the axis', () => {
  const pairing = byId('device-pairing');
  assert.ok(pairing);
  assert.equal(pairing.thread, 'pairing');
  assert.deepEqual(pairing.tracks, ['multidevice']);
  assert.equal(pairing.trackStatus.multidevice, 'documented');
  assert.equal(pairing.placement, 'undated');
  assert.equal(pairing.start, null);
  assert.equal(pairing.end, null);
  assert.equal(pairing.current, false);
  assert.equal(pairing.dateSource, 'none');
  assert.equal(pairing.employerId, '');
  assert.equal(pairing.org, 'Microsoft');
  assert.deepEqual(pairing.evidence, ['portfolio-documented']);
  assert.equal(pairing.evidence.includes('tentative-track'), false);
  assert.equal(pairing.laneCopy.multidevice.title, 'Motion-matched pairing between a portable device and a tracking camera');
  assert.equal(pairing.laneCopy.multidevice.subtitle, 'Microsoft patent; product and shipped status unconfirmed');
  assert.match(pairing.summary, /Microsoft patent US 9,162,144 B2/);
  assert.match(pairing.summary, /hands-free 3D motion-tracking system/);
  assert.match(pairing.summary, /matching device accelerometer gestures to camera-tracked motion/);
  assert.match(pairing.summary, /Product and shipped status remain unconfirmed/);
  assert.match(pairing.detail.join('\n'), /accelerometer motion gestures/);
  assert.match(pairing.detail.join('\n'), /pairing service matches those two series and notifies both devices/);
  assert.match(pairing.detail.join('\n'), /sole inventor Richard St\. Clair Bailey/);
  assert.match(pairing.detail.join('\n'), /assigned to Microsoft/);
  assert.match(pairing.detail.join('\n'), /rules out Magic Leap/);
  assert.match(pairing.detail.join('\n'), /US 9,389,699 B2/);
  assert.match(pairing.detail.join('\n'), /US 9,501,155 B2/);
  assert.match(pairing.detail.join('\n'), /stays off the axis/);
  assert.deepEqual(pairing.caveats, [
    'Patent filing confirms Microsoft-era multidevice pairing work, not a shipped product or project dates.'
  ]);
  assert.deepEqual(pairing.sources, [
    'Portfolio patent list',
    'US 9,162,144 B2 on Google Patents'
  ]);
  const pairingStory = [
    pairing.title,
    pairing.summary,
    pairing.short,
    pairing.org,
    pairing.detail.join('\n'),
    pairing.caveats.join('\n'),
    pairing.laneCopy.multidevice.title,
    pairing.laneCopy.multidevice.subtitle
  ].join('\n');
  assert.doesNotMatch(pairingStory, api.YEAR_RE);
  assert.doesNotMatch(pairingStory, /\b(Kinect|Xbox)\b/);
  assert.doesNotMatch(pairing.summary + pairing.laneCopy.multidevice.subtitle, /\bshipped\b(?! status)/i);

  const source = data.sources.find(item => item.label === 'US 9,162,144 B2 on Google Patents');
  assert.ok(source);
  assert.equal(source.url, 'https://patents.google.com/patent/US9162144B2/en');
  const patentLabels = data.sources.filter(item => /Google Patents/.test(item.label)).map(item => item.label);
  assert.ok(patentLabels.includes('US 6,677,962 on Google Patents'));
  assert.ok(patentLabels.includes('Spatial-aware reverberation patent on Google Patents'));
  assert.ok(patentLabels.includes('US 9,162,144 B2 on Google Patents'));

  const question = data.questions.find(item => item.id === 'q-props');
  assert.ok(question);
  assert.equal(question.priority, 4);
  assert.deepEqual(question.refs, ['tracked-props', 'device-pairing']);
  assert.match(question.prompt, /Tracking-enabled prop devices/);
  assert.match(question.prompt, /US 9,162,144 B2 is confirmed as Microsoft-assigned multidevice work/);
  assert.match(question.prompt, /ship in a companion product, or did it stay a prototype or patent/);
  assert.doesNotMatch(question.prompt, api.YEAR_RE);
  assert.doesNotMatch(question.prompt, /December 2011|October 2015|filed|granted/i);
  assert.match(question.datedNote, /filed December 2011/);
  assert.match(question.datedNote, /granted October 2015/);

  const revision = data.revisions.find(item => item.whenLabel === '25 December 2026');
  assert.ok(revision);
  assert.match(revision.label, /US 9,162,144 B2/);
  assert.match(revision.label, /Microsoft assignee/);
  assert.match(revision.label, /sole inventor/);
  assert.match(revision.label, /motion-matched pairing/);
  assert.match(revision.label, /multidevice lane is documented/);
  assert.match(revision.label, /stays off the axis with no shipped claim until Richard confirms/);
  assert.doesNotMatch(revision.label, api.YEAR_RE);

  const hidden = api.initialState(data);
  hidden.showYears = false;
  hidden.selected = 'device-pairing';
  const hiddenModel = api.viewModel(data, hidden);
  assert.equal(hiddenModel.undated.some(card => card.id === 'device-pairing'), true);
  assert.equal(hiddenModel.lanes.flatMap(lane => lane.bars).some(bar => bar.id === 'device-pairing'), false);
  const undatedCard = hiddenModel.undated.find(card => card.id === 'device-pairing');
  assert.equal(undatedCard.title, pairing.laneCopy.multidevice.title);
  assert.equal(undatedCard.subtitle, pairing.laneCopy.multidevice.subtitle);
  assert.equal(undatedCard.mark, '');
  assert.match(hiddenModel.detail.join('\n'), /Context: Microsoft/);
  assert.match(hiddenModel.detail.join('\n'), /US 9,162,144 B2 on Google Patents/);
  assert.match(hiddenModel.detail.join('\n'), /Open question: Tracking-enabled props/);
  assert.ok(hiddenModel.chips.includes('Portfolio'));
  assert.equal(hiddenModel.chips.includes('Lane is a guess'), false);
  assert.doesNotMatch(hiddenModel.detail.join('\n'), api.YEAR_RE);
  assert.doesNotMatch(api.flatten(hiddenModel).join('\n'), api.YEAR_RE);
  assert.doesNotMatch(api.popoutLines(data, pairing, false).join('\n'), api.YEAR_RE);
  assert.equal(hiddenModel.questions.find(item => item.ask.endsWith('Tracking-enabled props')).dated, '');
  assert.doesNotMatch(hiddenModel.questions.map(item => item.prompt).join('\n'), api.YEAR_RE);

  const shown = api.initialState(data);
  shown.showYears = true;
  shown.selected = 'device-pairing';
  const shownModel = api.viewModel(data, shown);
  assert.equal(shownModel.questions.find(item => item.ask.endsWith('Tracking-enabled props')).dated, question.datedNote);
  assert.match(shownModel.questions.find(item => item.ask.endsWith('Tracking-enabled props')).dated, /December 2011/);
  assert.match(shownModel.questions.find(item => item.ask.endsWith('Tracking-enabled props')).dated, /October 2015/);
  const storyOnly = text => text.split('\n').filter(line => !line.startsWith('Source:')).join('\n');
  assert.doesNotMatch(storyOnly(shownModel.detail.join('\n')), api.YEAR_RE);
  assert.doesNotMatch(storyOnly(api.popoutLines(data, pairing, true).join('\n')), api.YEAR_RE);
  assert.match(api.popoutLines(data, pairing, true).join('\n'), /Context: Microsoft/);
  assert.equal(api.formatSpan(pairing, true), '');
});

test('ambient-pairing is documented from US 8,843,649 B2 and stays off the axis', () => {
  const ambient = byId('ambient-pairing');
  const pairing = byId('device-pairing');
  assert.ok(ambient);
  assert.equal(ambient.thread, pairing.thread);
  assert.equal(ambient.thread, 'pairing');
  assert.deepEqual(ambient.tracks, ['multidevice']);
  assert.equal(ambient.trackStatus.multidevice, 'documented');
  assert.equal(ambient.placement, 'undated');
  assert.equal(ambient.start, null);
  assert.equal(ambient.end, null);
  assert.equal(ambient.current, false);
  assert.equal(ambient.dateSource, 'none');
  assert.equal(ambient.employerId, '');
  assert.equal(ambient.org, 'Microsoft');
  assert.deepEqual(ambient.evidence, ['portfolio-documented']);
  assert.equal(ambient.evidence.includes('tentative-track'), false);
  assert.equal(ambient.title, 'Pairing nearby devices by shared surroundings');
  assert.equal(ambient.laneCopy.multidevice.title, 'Nearby devices trust each other by sensing the same surroundings');
  assert.equal(ambient.laneCopy.multidevice.subtitle, 'Microsoft patent; product and shipped status unconfirmed');
  assert.match(ambient.summary, /Microsoft patent US 8,843,649 B2/);
  assert.match(ambient.summary, /capture the same surroundings/);
  assert.match(ambient.summary, /Product and shipped status remain unconfirmed/);
  assert.match(ambient.detail.join('\n'), /ambient information/);
  assert.match(ambient.detail.join('\n'), /comparison system/);
  assert.match(ambient.detail.join('\n'), /personal area network/);
  assert.match(ambient.detail.join('\n'), /passive and active pairing/);
  assert.match(ambient.detail.join('\n'), /one-to-one to many-to-many/);
  assert.match(ambient.detail.join('\n'), /Richard confirmed he is the sole inventor/);
  assert.match(ambient.detail.join('\n'), /Establishment of Pairing Between Communication Devices/);
  assert.match(ambient.detail.join('\n'), /stays off the axis/);
  assert.deepEqual(ambient.caveats, [
    'Patent filing confirms Microsoft-era multidevice pairing work, not a shipped product or project dates.'
  ]);
  assert.deepEqual(ambient.sources, [
    'Portfolio patent list',
    'US 8,843,649 B2 on Google Patents'
  ]);
  const ambientStory = [
    ambient.title,
    ambient.summary,
    ambient.short,
    ambient.org,
    ambient.detail.join('\n'),
    ambient.caveats.join('\n'),
    ambient.laneCopy.multidevice.title,
    ambient.laneCopy.multidevice.subtitle
  ].join('\n');
  assert.doesNotMatch(ambientStory, api.YEAR_RE);
  assert.doesNotMatch(ambientStory, /2012\/0317297/);
  assert.doesNotMatch(ambientStory, /TENTATIVE|best guess|unconfirmed identity|Richard Bailey of Seattle|middle name/i);
  assert.doesNotMatch(ambient.summary + ambient.laneCopy.multidevice.subtitle, /\bshipped\b(?! status)/i);

  const source = data.sources.find(item => item.label === 'US 8,843,649 B2 on Google Patents');
  assert.ok(source);
  assert.equal(source.url, 'https://patents.google.com/patent/US8843649B2/en');

  const question = data.questions.find(item => item.id === 'q-companion');
  assert.ok(question);
  assert.equal(question.priority, 7);
  assert.deepEqual(question.refs, ['magic-leap-devices', 'magic-leap-tools', 'device-pairing', 'ambient-pairing']);
  assert.match(question.prompt, /US 8,843,649 B2 is confirmed as Richard's Microsoft pairing patent/);
  assert.match(question.prompt, /Did the ambient-pairing idea ship, or did it stay a patent/);
  assert.doesNotMatch(question.prompt, /confirm whether US 8,843,649 B2 is yours/);
  assert.doesNotMatch(question.prompt, api.YEAR_RE);
  assert.doesNotMatch(question.prompt, /June 2011|September 2014|filed|granted/i);
  assert.match(question.datedNote, /filed June 2011/);
  assert.match(question.datedNote, /granted September 2014/);
  assert.match(question.datedNote, /13\/154,709/);
  assert.match(question.datedNote, /US 2012\/0317297 A1/);

  const props = data.questions.find(item => item.id === 'q-props');
  assert.deepEqual(props.refs, ['tracked-props', 'device-pairing']);

  const priorRevision = data.revisions.find(item => item.whenLabel === '29 December 2026' && /best guess/.test(item.label));
  assert.ok(priorRevision);
  assert.match(priorRevision.label, /marked tentative/);
  const revision = data.revisions.filter(item => item.whenLabel === '29 December 2026').at(-1);
  assert.ok(revision);
  assert.match(revision.label, /Richard confirmed that US 8,843,649 B2 is his patent/);
  assert.match(revision.label, /sole inventor/);
  assert.match(revision.label, /Establishment of Pairing Between Communication Devices/);
  assert.match(revision.label, /documented on the multidevice lane/);
  assert.match(revision.label, /stays off the axis/);
  assert.match(revision.label, /no shipped claim/);
  assert.match(revision.label, /asks only whether it shipped/);
  assert.doesNotMatch(revision.label, api.YEAR_RE);

  const hidden = api.initialState(data);
  hidden.showYears = false;
  hidden.selected = 'ambient-pairing';
  const hiddenModel = api.viewModel(data, hidden);
  assert.equal(hiddenModel.undated.some(card => card.id === 'ambient-pairing'), true);
  assert.equal(hiddenModel.lanes.flatMap(lane => lane.bars).some(bar => bar.id === 'ambient-pairing'), false);
  const undatedCard = hiddenModel.undated.find(card => card.id === 'ambient-pairing');
  assert.equal(undatedCard.title, ambient.laneCopy.multidevice.title);
  assert.equal(undatedCard.subtitle, ambient.laneCopy.multidevice.subtitle);
  assert.equal(undatedCard.mark, '');
  assert.match(hiddenModel.connection, /Same story/);
  assert.match(hiddenModel.connection, /Portable device pairing/);
  assert.match(hiddenModel.connection, /Not a cause/);
  assert.match(hiddenModel.detail.join('\n'), /Context: Microsoft/);
  assert.match(hiddenModel.detail.join('\n'), /Portfolio patent list/);
  assert.match(hiddenModel.detail.join('\n'), /US 8,843,649 B2 on Google Patents/);
  assert.match(hiddenModel.detail.join('\n'), /Portable device pairing is the same story thread. Not a cause./);
  assert.match(hiddenModel.detail.join('\n'), /Open question: Companion and multiscreen projects/);
  assert.ok(hiddenModel.chips.includes('Portfolio'));
  assert.equal(hiddenModel.chips.includes('Lane is a guess'), false);
  assert.doesNotMatch(hiddenModel.detail.join('\n'), api.YEAR_RE);
  assert.doesNotMatch(api.flatten(hiddenModel).join('\n'), api.YEAR_RE);
  assert.doesNotMatch(api.popoutLines(data, ambient, false).join('\n'), api.YEAR_RE);
  assert.equal(hiddenModel.questions.find(item => item.ask.endsWith('Companion and multiscreen projects')).dated, '');
  assert.doesNotMatch(hiddenModel.questions.map(item => item.prompt).join('\n'), api.YEAR_RE);

  const shown = api.initialState(data);
  shown.showYears = true;
  shown.selected = 'ambient-pairing';
  const shownModel = api.viewModel(data, shown);
  assert.equal(shownModel.questions.find(item => item.ask.endsWith('Companion and multiscreen projects')).dated, question.datedNote);
  assert.match(shownModel.questions.find(item => item.ask.endsWith('Companion and multiscreen projects')).dated, /June 2011/);
  assert.match(shownModel.questions.find(item => item.ask.endsWith('Companion and multiscreen projects')).dated, /September 2014/);
  const storyOnly = text => text.split('\n').filter(line => !line.startsWith('Source:')).join('\n');
  assert.doesNotMatch(storyOnly(shownModel.detail.join('\n')), api.YEAR_RE);
  assert.doesNotMatch(storyOnly(api.popoutLines(data, ambient, true).join('\n')), api.YEAR_RE);
  assert.match(api.popoutLines(data, ambient, true).join('\n'), /Context: Microsoft/);
  assert.doesNotMatch(api.popoutLines(data, ambient, true).join('\n'), /Guess/);
  assert.equal(api.formatSpan(ambient, true), '');

  hidden.selected = 'device-pairing';
  const pairingHidden = api.viewModel(data, hidden);
  assert.match(pairingHidden.connection, /Pairing nearby devices by shared surroundings/);
  assert.match(pairingHidden.detail.join('\n'), /Pairing nearby devices by shared surroundings is the same story thread. Not a cause./);
});

test('xbox-one-audio is a confirmed compute bar with a borrowed Kinect-era window', () => {
  const audio = byId('xbox-one-audio');
  const kinect = byId('kinect');
  assert.ok(audio);
  assert.equal(audio.thread, 'xbox-one-audio');
  assert.notEqual(audio.thread, kinect.thread);
  assert.deepEqual(audio.tracks, ['compute']);
  assert.equal(audio.trackStatus.compute, 'documented');
  assert.equal(audio.placement, 'axis');
  assert.equal(audio.start, '2011-05');
  assert.equal(audio.end, '2015-03');
  assert.equal(audio.start, kinect.start);
  assert.equal(audio.end, kinect.end);
  assert.equal(audio.current, false);
  assert.equal(audio.dateStatus, 'tentative');
  assert.equal(audio.dateSource, 'project');
  assert.equal(audio.employerId, 'ms2');
  assert.equal(audio.org, 'Microsoft');
  assert.deepEqual(audio.evidence, ['confirmed-by-richard', 'tentative-date']);
  assert.equal(audio.title, "Keeping a console's dedicated audio chip busy");
  assert.equal(audio.laneCopy.compute.title, "Keeping a console's dedicated audio chip busy");
  assert.equal(audio.laneCopy.compute.subtitle, 'Matching spatial-audio work to a dedicated 3D-voice processor');
  assert.match(audio.summary, /Xbox One/);
  assert.match(audio.summary, /dedicated audio processing chip/);
  assert.match(audio.summary, /196 3D voices at once/);
  assert.match(audio.detail.join('\n'), /maximize the use of the dedicated audio processing chip/);
  assert.match(audio.detail.join('\n'), /Neural Engine/);
  assert.match(audio.detail.join('\n'), /Forza spatial audio/);
  assert.match(audio.detail.join('\n'), /story link, not a cause/);
  assert.match(audio.detail.join('\n'), /separate thread from the Kinect-era body-tracking work/);
  assert.match(audio.caveats.join('\n'), /borrowed from the Kinect-era project record/);
  assert.match(audio.caveats.join('\n'), /not a confirmed month range for the audio work/);
  assert.deepEqual(audio.sources, ["Richard's own account (31 December 2026)"]);
  const audioStory = [
    audio.title,
    audio.summary,
    audio.short,
    audio.org,
    audio.detail.join('\n'),
    audio.caveats.join('\n'),
    audio.laneCopy.compute.title,
    audio.laneCopy.compute.subtitle
  ].join('\n');
  assert.doesNotMatch(audioStory, api.YEAR_RE);
  assert.doesNotMatch(audio.summary + audio.title + audio.laneCopy.compute.title, /\bshipped\b/i);
  assert.match(audio.caveats.join('\n'), /No shipped claim/);

  const question = data.questions.find(item => item.id === 'q-xbox-one-audio');
  assert.ok(question);
  assert.equal(question.priority, 2);
  assert.equal(data.questions[1].id, 'q-xbox-one-audio');
  assert.deepEqual(question.refs, ['xbox-one-audio']);
  assert.equal(question.prompt, 'Xbox One audio chip: was this inside the same Kinect-era role window, or a separate stretch? Was the work at the system level (shared by every game) or for specific titles, and did it ship with the console?');
  assert.doesNotMatch(question.ask + question.prompt, api.YEAR_RE);
  assert.match(question.datedNote, /May 2011/);
  assert.match(question.datedNote, /March 2015/);
  assert.match(question.datedNote, /not a confirmed range for the Xbox One audio work/);

  const revision = data.revisions.find(item => item.whenLabel === '1 January 2027');
  assert.ok(revision);
  assert.match(revision.label, /Richard confirmed/);
  assert.match(revision.label, /Xbox One/);
  assert.match(revision.label, /196 3D voices at once/);
  assert.match(revision.label, /confirmed by Richard/);
  assert.match(revision.label, /dates are a guess/);
  assert.match(revision.label, /Kinect-era project record/);
  assert.match(revision.label, /no shipped claim/);
  assert.doesNotMatch(revision.label, api.YEAR_RE);

  const hidden = api.initialState(data);
  hidden.showYears = false;
  hidden.selected = 'xbox-one-audio';
  const hiddenModel = api.viewModel(data, hidden);
  const hiddenBar = hiddenModel.lanes.find(lane => lane.id === 'compute').bars.find(bar => bar.id === 'xbox-one-audio');
  assert.ok(hiddenBar);
  assert.equal(hiddenBar.dashed, true);
  assert.equal(hiddenBar.when, '');
  assert.match(hiddenModel.detail.join('\n'), /Context: Microsoft/);
  assert.match(hiddenModel.detail.join('\n'), /Richard's own account \(31 December/);
  assert.match(hiddenModel.detail.join('\n'), /Open question: Xbox One audio chip window and scope/);
  assert.ok(hiddenModel.chips.includes('Richard'));
  assert.ok(hiddenModel.chips.includes('Date is a guess'));
  assert.equal(hiddenModel.chips.includes('Lane is a guess'), false);
  assert.doesNotMatch(hiddenModel.detail.join('\n'), api.YEAR_RE);
  assert.doesNotMatch(api.flatten(hiddenModel).join('\n'), api.YEAR_RE);
  assert.doesNotMatch(api.popoutLines(data, audio, false).join('\n'), api.YEAR_RE);
  assert.equal(hiddenModel.questions.find(item => item.ask.endsWith('Xbox One audio chip window and scope')).dated, '');
  assert.doesNotMatch(hiddenModel.questions.map(item => item.prompt).join('\n'), api.YEAR_RE);

  const shown = api.initialState(data);
  shown.showYears = true;
  shown.selected = 'xbox-one-audio';
  shown.viewStart = 2011 * 12;
  shown.visibleMonths = 48;
  shown.trackWidth = 1400;
  const shownModel = api.viewModel(data, shown);
  const bar = shownModel.lanes.find(lane => lane.id === 'compute').bars.find(item => item.id === 'xbox-one-audio');
  assert.ok(bar);
  assert.equal(bar.dashed, true);
  assert.equal(bar.headline, audio.laneCopy.compute.title);
  assert.equal(bar.when, api.formatSpan(audio, true));
  assert.match(bar.when, /May 2011/);
  assert.match(bar.when, /March 2015/);
  assert.equal(shownModel.questions.find(item => item.ask.endsWith('Xbox One audio chip window and scope')).dated, question.datedNote);
  assert.match(shownModel.detail.join('\n'), /May 2011/);
  assert.match(api.popoutLines(data, audio, true).join('\n'), /May 2011/);
  assert.match(api.popoutLines(data, audio, true).join('\n'), /Guess/);
  assert.doesNotMatch(api.popoutLines(data, audio, false).join('\n'), api.YEAR_RE);
  assert.equal(kinect.dateStatus, 'portfolio-documented');
  assert.equal(kinect.tracks.includes('authoring'), true);
});
