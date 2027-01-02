// Static guard for the keyboard-accessibility baseline (WCAG 2.4.1/2.4.7/2.4.11).
// Fails if the skip link, visible focus ring, sticky-header scroll padding,
// keyboard-operable dashboard cards, labelled dialog close buttons, or the
// focusable file-upload input regress. Run: npm run test:a11y
import fs from 'node:fs';

const app = fs.readFileSync(new URL('../src/main-v2.jsx', import.meta.url), 'utf8');
const css = fs.readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');

let failures = 0;
const expect = (condition, label) => {
  if (condition) console.log(`ok - ${label}`);
  else { failures += 1; console.error(`FAIL - ${label}`); }
};

expect((app.match(/className="skip-link" href="#main-content"/g) || []).length >= 2,
  'skip link present on Home and Workspace shells');
expect((app.match(/id="main-content" tabIndex=\{-1\}/g) || []).length >= 2,
  'main landmark is the focusable skip-link target');
expect(/\.skip-link:focus-visible/.test(css), 'skip link becomes visible on keyboard focus');
expect(/button:focus-visible/.test(css) && /\[role="button"\]:focus-visible/.test(css),
  'visible :focus-visible ring covers buttons and role=button cards');
expect(/scroll-padding-top/.test(css), 'scroll padding keeps focus clear of the sticky header');
expect(/master-cv-card[^>]*tabIndex=\{0\}[^>]*onKeyDown/.test(app),
  'Master CV dashboard card is keyboard operable');
expect(/new-card[^>]*tabIndex=\{0\}[^>]*onKeyDown/.test(app),
  'New Application dashboard card is keyboard operable');
expect((app.match(/aria-label="Close dialog"/g) || []).length >= 3,
  'icon-only dialog close buttons have accessible names');
expect(/\.dropzone input \{[^}]*opacity: 0/.test(css) && /\.dropzone:focus-within/.test(css),
  'CV/JD file input stays keyboard-focusable with a dropzone focus ring');
expect(/prefers-reduced-motion/.test(css), 'reduced-motion preference still honoured');
expect((app.match(/role="dialog" aria-modal="true"/g) || []).length >= 4,
  'all four modal cards expose role=dialog with aria-modal');
expect(/function useDialogFocus\(open,onClose\)/.test(app) &&
  /e\.key==='Escape'/.test(app) && /e\.key!=='Tab'/.test(app),
  'dialogs trap Tab, close on Escape (useDialogFocus)');
expect(/trigger\.isConnected/.test(app) && /trigger\.focus\(\)/.test(app),
  'closing a dialog restores focus to its trigger when still mounted');

expect(/@media \(forced-colors: active\)/.test(css),
  'forced-colors (Windows High Contrast) block present');
expect(/\.career-toggle button\.active[^}]*Highlight/.test(css) &&
  /\.interview-progress \.dot\.done[^}]*Highlight/.test(css),
  'selected toggle and progress-dot state survive forced colors via Highlight');
expect(/\.primary[^}]*border: 1px solid ButtonBorder/.test(css) &&
  /outline-color: Highlight/.test(css),
  'borderless primary buttons gain ButtonBorder edge; focus ring uses Highlight');

expect(/function handleTabListKeyDown\(e\)/.test(app) &&
  /'ArrowRight','ArrowLeft','Home','End'/.test(app),
  'tab lists support ArrowLeft/ArrowRight/Home/End (APG tabs pattern)');
expect((app.match(/tabIndex=\{activeTab === '[a-z]+' \? 0 : -1\}/g) || []).length >= 6,
  'roving tabindex: only the selected tab in each group is a Tab stop');
expect((app.match(/role="tablist" aria-label="[^"]+" onKeyDown=\{handleTabListKeyDown\}/g) || []).length >= 2,
  'both tab lists are labelled and wired to the keyboard handler');

expect(!/mode-switch"[^>]*role="tablist"/.test(app) &&
  /mode-switch" role="group" aria-label="CV review mode"/.test(app) &&
  (app.match(/aria-pressed=\{(?:prep|career)===/g) || []).length >= 4,
  'two-option mode/career toggles are labelled groups with aria-pressed, not a tablist without tabs');
expect(/htmlFor="targetCompany"/.test(app) && /id="targetCompany"/.test(app) &&
  /htmlFor="targetRole"/.test(app) && /id="targetRole"/.test(app) &&
  /htmlFor="interviewTypedInput"/.test(app),
  'visible form labels are programmatically associated via htmlFor/id');
expect((app.match(/aria-label="(?:Your CV text|Target job description text|Edit your CV text|Email address|Role you are applying for)"/g) || []).length >= 5 &&
  /aria-label="Real business problem to solve"/.test(app),
  'placeholder-only inputs/textareas have accessible names (placeholder is not a label)');

expect((app.match(/className="chat-bubble" role="status"/g) || []).length >= 2,
  'chat responding/drafting bubbles are polite status messages (WCAG 4.1.3), not silent visual-only text');
expect(/aria-busy=\{loading\}disabled=\{loading\|\|!cv\.trim\(\)/.test(app) &&
  /aria-busy=\{planLoading\} disabled=\{planLoading\}/.test(app) &&
  /aria-busy=\{loading\} disabled=\{loading\|\|!problem\.trim\(\)\}/.test(app),
  'CV-review, 7-day sprint and demo async buttons expose aria-busy while working');

expect(/aria-invalid=\{emailError\?true:undefined\} aria-describedby=\{emailError\?'login-email-error':undefined\}/.test(app) &&
  /id="login-email-error" role="alert" className="field-error"/.test(app) &&
  !/alert\('Please enter your email\.'\)/.test(app),
  'login email error is inline text tied to the field (aria-invalid/describedby, WCAG 3.3.1), not a blocking alert()');
expect(/const submitEmail=\(\)=>\{const value=email\.trim\(\);if\(!\/\^\[\^\\s@\]\+@\[\^\\s@\]\+\\\.\[\^\\s@\]\+\$\/\.test\(value\)\)\{setEmailError\(/.test(app) &&
  /onChange=\{e=>\{setEmail\(e\.target\.value\);if\(emailError\)setEmailError\(''\)\}\}/.test(app) &&
  /\.field-error \{[^}]*color: #b42318/.test(css),
  'login validates email format on Continue/Enter and clears the error as the user edits');

expect(/<button type="button" className="ghost-sm danger" aria-label=\{`Delete application \$\{a\.role\|\|'General Role'\}`\} title=\{`Delete application \$\{a\.role\|\|'General Role'\}`\} onClick=\{\(\)=>del\(a\.id\)\}><span aria-hidden="true">✕<\/span><\/button>/.test(app) &&
  !/onClick=\{\(\)=>del\(a\.id\)\}>✕<\/button>/.test(app),
  'icon-only application delete button names its target, not a bare ✕ (WCAG 4.1.2/2.4.6)');
expect(/<button type="button" className="ghost-sm danger" aria-label=\{`Delete interview report for \$\{iv\.role\|\|'General Interview'\}`\} title=\{`Delete interview report for \$\{iv\.role\|\|'General Interview'\}`\} onClick=/.test(app) &&
  /<Trash2 size=\{14\} aria-hidden="true"\/>/.test(app) &&
  !/title="Delete interview" onClick/.test(app),
  'icon-only interview delete button names its target; title is not its only name (WCAG 4.1.2/2.4.6)');

expect((app.match(/aria-label=\{`Start Free Course: \$\{c\.title\} \(opens in a new tab\)`\}/g) || []).length >= 2 &&
  !/className="course-link-btn"\s*>\s*Start Free Course/.test(app),
  'repeated course links name their course and warn about the new tab, not identical "Start Free Course" (WCAG 2.4.4/G201)');
expect((app.match(/className="course-chip" aria-label="[^"]+ \(opens in a new tab\)"/g) || []).length >= 3 &&
  (app.match(/<span aria-hidden="true">↗<\/span>/g) || []).length >= 3,
  'certification chips warn screen readers about the new tab; decorative ↗ hidden from AT (WCAG G201)');

expect(/<input type="email" name="email" inputMode="email" autoCapitalize="none" autoCorrect="off" spellCheck=\{false\} enterKeyHint="go"[^>]*autoComplete="email"/.test(app),
  'login email field gives mobile keyboards/autofill the right hints (name/inputMode/no auto-capitalise or spellcheck, WCAG 1.3.5 purpose retained)');

expect((app.match(/className=\{`chat-mic-btn \$\{isListening \? 'listening' : ''\}`\}[\s\S]{0,300}?aria-label="Voice input" aria-pressed=\{isListening\}/g) || []).length >= 2 &&
  (app.match(/<Mic size=\{18\} aria-hidden="true" \/>/g) || []).length >= 2,
  'icon-only chat mic buttons have a fixed accessible name + aria-pressed listening state, not title alone (WCAG 4.1.2)');

expect(/<div className="dash-tabs" role="group" aria-label="Dashboard views">/.test(app) &&
  /<button type="button" className=\{tab==='apps'\?'selected':''\} aria-pressed=\{tab==='apps'\} onClick=\{\(\)=>handleTab\('apps'\)\}><span aria-hidden="true">📁<\/span> My Applications/.test(app) &&
  /<button type="button" className=\{tab==='interviews'\?'selected':''\} aria-pressed=\{tab==='interviews'\} onClick=\{\(\)=>handleTab\('interviews'\)\}><span aria-hidden="true">🎙️<\/span> Interview History/.test(app),
  'dashboard view toggle exposes selected state via aria-pressed in a labelled group; decorative emoji hidden from AT (WCAG 4.1.2)');

expect(/const voiceActionable=status==='idle'\|\|status==='permission'\|\|status==='error';/.test(app) &&
  /voice-card handsfree \$\{status\}`\} onClick=\{voiceActionable\?startJourney:undefined\} role="button" tabIndex=\{voiceActionable\?0:-1\} aria-disabled=\{voiceActionable\?undefined:true\} onKeyDown=\{e=>\{if\(voiceActionable&&\(e\.key==='Enter'\|\|e\.key===' '\)\)\{e\.preventDefault\(\);startJourney\(\)\}\}\}/.test(app) &&
  !/voice-card[^>]*onKeyDown=\{e=>\{if\(e\.key==='Enter'/.test(app),
  'interview voice card: keyboard activation gated like mouse (idle/permission/error only), removed from Tab order + aria-disabled while speaking/listening/thinking, so Enter/Space cannot restart mid-answer (APG button pattern)');

expect(/<input type="checkbox" aria-labelledby=\{`sug-section-\$\{s\.id\} sug-label-\$\{s\.id\}`\} aria-describedby=\{`sug-preview-\$\{s\.id\}`\} checked=\{checked\.has\(s\.id\)\}/.test(app) &&
  /<span className="sug-icon" aria-hidden="true">\{s\.icon\}<\/span>/.test(app) &&
  /<span className="sug-section" id=\{`sug-section-\$\{s\.id\}`\}>\{s\.section\}<\/span>/.test(app) &&
  /<b className="sug-label" id=\{`sug-label-\$\{s\.id\}`\}>\{s\.label\}<\/b>/.test(app) &&
  /<span className="sug-preview" id=\{`sug-preview-\$\{s\.id\}`\}>\{s\.preview\}<\/span>/.test(app),
  'CV suggestion checkboxes take a concise name from visible section+label (aria-labelledby, WCAG 2.5.3), preview is the description, decorative emoji hidden — not the whole card incl. preview as the name');

expect(/<div className="jd-match-track" role="meter" aria-label="JD keyword match" aria-valuemin=\{0\} aria-valuemax=\{100\} aria-valuenow=\{jdMatchPct\} aria-valuetext=/.test(app) &&
  /<div className="jd-match-fill" aria-hidden="true"/.test(app) &&
  !/className="jd-match-track" role="progressbar"/.test(app),
  'JD keyword match bar is a labelled meter (measurement, not task progress) with 0-100 value + band in aria-valuetext; decorative fill hidden (WCAG 4.1.2/1.4.1)');

expect((app.match(/<img src="\/logo\.svg" alt="" style=/g) || []).length >= 2 &&
  !/alt="GetJobReady(?: Logo)?"/.test(app),
  'brand logo beside visible GetJobReady text is decorative (alt=""), so the brand button/heading name is not duplicated (WCAG 1.1.1)');

expect(/<div className="scenario-picker" role="group" aria-label="Role-play scenario">/.test(app) &&
  /aria-pressed=\{selectedScenarioId === sc\.id\}/.test(app) &&
  /<span aria-hidden="true">\{sc\.avatar\}<\/span>/.test(app),
  'role-play scenario picker is a labelled group; selected scenario exposed via aria-pressed (not .active styling alone), decorative avatar hidden from AT (WCAG 4.1.2/1.4.1)');

expect(/<div className="interview-progress" role="progressbar" aria-label="Interview progress" aria-valuemin=\{1\} aria-valuemax=\{maxTurns\} aria-valuenow=\{turn\} aria-valuetext=\{`Question \$\{turn\} of \$\{maxTurns\}`\}>/.test(app) &&
  /<div key=\{i\} aria-hidden="true" className=\{`dot /.test(app),
  'interview progress dots are a labelled progressbar (turn of maxTurns in value+valuetext), decorative dots hidden from AT (WCAG 4.1.2/1.4.1)');

expect(/pipe-step \$\{hasMaster\?'done':''\}`\} role="button" tabIndex=\{0\} aria-label=\{hasMaster\?'Step 1 of 3: Master CV saved, update your Master CV':'Step 1 of 3: Upload and finalise your Master CV'\} onClick=\{onMasterCV\} onKeyDown=\{e=>\{if\(e\.key==='Enter'\|\|e\.key===' '\)\{e\.preventDefault\(\);onMasterCV\(\)\}\}\}/.test(app) &&
  /pipe-step \$\{hasMaster\?'active':''\}`\} role="button" tabIndex=\{hasMaster\?0:-1\} aria-disabled=\{hasMaster\?undefined:true\} aria-label=\{hasMaster\?'Step 2 of 3: Add a job application':'Step 2 of 3: Add a job application, complete step 1 first'\} onClick=\{hasMaster\?onNewApp:undefined\} onKeyDown=\{e=>\{if\(hasMaster&&\(e\.key==='Enter'\|\|e\.key===' '\)\)\{e\.preventDefault\(\);onNewApp\(\)\}\}\}/.test(app) &&
  (app.match(/<div className="pipe-arrow" aria-hidden="true">/g) || []).length >= 2,
  'dashboard pipeline steps 1-2 are keyboard-operable buttons (Enter/Space, step 2 out of Tab order + aria-disabled until Master CV exists), decorative arrows hidden — not mouse-only clickable divs (WCAG 2.1.1/4.1.2)');

expect(/<button type="button" className="secondary" aria-label=\{`Edit CV for \$\{a\.role\|\|'General Role'\}`\} onClick=\{\(\)=>onEditCV\(a\)\}>/.test(app) &&
  /<button type="button" className="primary" style=\{\{padding:'10px 14px',fontSize:'12px'\}\} aria-label=\{`Interview for \$\{a\.role\|\|'General Role'\}`\} onClick=\{\(\)=>onInterview\(a\)\}>/.test(app) &&
  /<button type="button" className="primary" style=\{\{padding:'8px 14px',fontSize:'12px'\}\} aria-label=\{`View Full Report & Audio for \$\{iv\.role\|\|'General Interview'\}`\} onClick=/.test(app),
  'repeated dashboard card actions name their role, visible label first — not identical Edit CV/Interview/View Full Report entries in a buttons list (WCAG 2.4.6/2.5.3)');

expect(/<button type="button" className="ghost-sm" aria-expanded=\{showEdit\} aria-controls="raw-cv-editor" onClick=\{\(\)=>\{/.test(app) &&
  /<div className="edit-panel" id="raw-cv-editor" hidden=\{!showEdit\}>/.test(app) &&
  /\.edit-panel\[hidden\] \{ display: none; \}/.test(css) &&
  !/\{showEdit&&<div className="edit-panel">/.test(app),
  'raw CV editor is an APG disclosure: button reports aria-expanded and controls the always-mounted panel, hidden (not just unmounted) while collapsed so aria-controls always resolves (WCAG 4.1.2/1.3.1)');

expect(/<audio controls aria-label=\{`Recorded voice audio for question \$\{i\+1\}`\} src=\{x\.audioUrl\} preload="none"\/>/.test(app) &&
  /aria-label=\{`\$\{activeAudio==='q'\+i\?'Stop Question':'Hear Question'\} \$\{i\+1\}`\}/.test(app) &&
  /aria-label=\{`\$\{activeAudio==='a'\+i\?'Stop Answer':'Hear Your Answer'\} \$\{i\+1\}`\}/.test(app) &&
  /aria-label=\{`\$\{activeAudio==='m'\+i\?'Stop Model':'Hear Model STAR'\} \$\{i\+1\}`\}/.test(app),
  'repeated transcript audio controls name their question, visible label first — not identical Hear Question/Answer/Model buttons and unnamed players per turn (WCAG 2.4.6/2.5.3/4.1.2)');

expect(/<div className="chat-stream" role="log" aria-live="polite" aria-label=\{`Conversation with \$\{scenario\.persona\}`\}>/.test(app) &&
  /<div className="chat-stream" role="log" aria-live="polite" aria-label="Conversation with Alex Rivera">/.test(app) &&
  !/<div className="chat-stream">/.test(app),
  'both chat streams are labelled polite logs (role=log, implicit aria-atomic=false), so newly appended AI replies are announced without re-reading the whole history or moving focus (WCAG 4.1.3/ARIA23)');

if (failures) { console.error(`${failures} accessibility check(s) failed`); process.exit(1); }
console.log('accessibility-smoke: all checks passed');
