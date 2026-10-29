// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Sample page for the HITL chat variant, served by scripts/serve-chat.mjs. That local server starts
// the chat and reports its review status with your AWS credentials, so the stack needs no public endpoint.
(async () => {
  const cfg = await (await fetch('/config.json')).json();
  let chatRef = null;
  let touchpoint = null;
  const status = async () => (await fetch('/status', { headers: { 'x-chat-ref': chatRef } })).json();

  // Touchpoint's `details` hook: the local server starts the chat; the page only keeps a chatRef to
  // ask about its own chat.
  async function details() {
    const r = await fetch('/start', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    if (!r.ok) throw new Error(`start chat failed: ${r.status}`);
    const chat = await r.json();
    chatRef = chat.chatRef;
    watchForDecision();
    return { contactId: chat.contactId, participantId: chat.participantId, participantToken: chat.participantToken };
  }

  // After the review the flow re-enters the Agentic CX block, which only starts when it receives a
  // message from the customer's side. So once the decision is in, send a hidden choice: it restarts
  // the AI agent without the customer typing, and Touchpoint draws no bubble for it.
  function watchForDecision() {
    let wasPending = false;
    const timer = setInterval(async () => {
      try {
        const st = await status();
        if (st.status === 'pending') wasPending = true;
        if (wasPending && st.status === 'decided') {
          clearInterval(timer);
          // Give the specialist team's message a moment to arrive first.
          if (st.resume) setTimeout(() => touchpoint?.conversationHandler.sendChoice('resume'), 1500);
        }
      } catch {
        clearInterval(timer); // the chat ended
      }
    }, 3000);
  }

  // Next-step chips (QuickReplies modality): tapping one sends it as the customer's message.
  function quickReplies({ data, conversationHandler, enabled }) {
    const { html } = window.amazonConnectTouchpoint;
    const chip = {
      border: '1.5px solid #2563eb', background: enabled ? '#ffffff' : '#f3f3f3', color: '#111',
      borderRadius: '22px', padding: '10px 18px', fontSize: '15px', fontWeight: 600,
      cursor: enabled ? 'pointer' : 'default', opacity: enabled ? 1 : 0.55, fontFamily: 'inherit',
    };
    return html`<div style=${{ display: 'flex', flexWrap: 'wrap', gap: '8px', marginTop: '6px' }}>
      ${((data && data.options) || []).map((o) => html`<button key=${o} style=${chip} disabled=${!enabled}
          onClick=${() => enabled && conversationHandler.sendText(o)}>${o}</button>`)}
    </div>`;
  }

  // Live review card (ReviewStatus modality): "With a specialist" until the decision is in, then
  // "Reviewed by a specialist".
  function reviewStatus({ data }) {
    const { html, React } = window.amazonConnectTouchpoint;
    const [done, setDone] = React.useState(false);
    React.useEffect(() => {
      const t = setInterval(async () => {
        try {
          if ((await status()).status === 'decided') { setDone(true); clearInterval(t); }
        } catch { clearInterval(t); }
      }, 3000);
      return () => clearInterval(t);
    }, []);
    const d = data || {};
    const accent = done ? '#2e9d57' : '#1f6feb';
    return html`<div style=${{ width: '100%', boxSizing: 'border-box', borderRadius: '14px', overflow: 'hidden',
                               border: `1.5px solid ${accent}`, background: done ? '#eef8f1' : '#eaf2ff', color: '#111' }}>
      <style>${`@keyframes rsSlide{0%{transform:translateX(-100%)}100%{transform:translateX(250%)}}
                @keyframes rsPulse{0%,100%{opacity:1}50%{opacity:.35}}`}</style>
      <div style=${{ display: 'flex', gap: '12px', alignItems: 'center', padding: '12px 14px' }}>
        <div style=${{ width: '34px', height: '34px', borderRadius: '50%', background: accent, color: '#fff', flexShrink: 0,
                       display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 800, fontSize: '18px',
                       animation: done ? 'none' : 'rsPulse 1.6s ease-in-out infinite' }}>${done ? '✓' : '•••'}</div>
        <div>
          <div style=${{ fontWeight: 800, fontSize: '15px' }}>${done ? 'Reviewed by a specialist' : (d.title || 'With a specialist')}</div>
          <div style=${{ fontSize: '13px', color: '#5a5a5a', marginTop: '2px' }}>${done ? 'Their decision is below.' : d.detail}</div>
        </div>
      </div>
      ${done ? null : html`<div style=${{ height: '4px', background: 'rgba(31,111,235,0.18)', overflow: 'hidden' }}>
        <div style=${{ width: '40%', height: '100%', background: accent, animation: 'rsSlide 1.4s ease-in-out infinite' }}></div></div>`}
    </div>`;
  }

  // Agentic CX designer delivers custom modalities keyed "<id>/<language>"; register both spellings.
  const register = (id, fn) => ({ [id]: fn, [`${id}/en-GB`]: fn, [`${id}/en-US`]: fn });
  const icon = `${location.origin}/img/assistant.svg`;
  touchpoint = await window.amazonConnectTouchpoint.create({
    config: { details, region: cfg.region, instanceId: cfg.instanceId },
    input: 'text',
    colorMode: 'light',
    windowSize: 'floating',
    containerStyle: { top: '76px', bottom: '16px', right: '16px', height: 'auto', maxHeight: 'calc(100vh - 92px)',
                      boxShadow: '0 14px 44px rgba(0,0,0,0.22)', border: '1px solid rgba(0,0,0,0.08)' },
    launchIcon: icon,
    brandIcon: icon,
    assistantName: 'AnyCompany Assistant',
    assistantIcon: icon,
    avatarShape: 'round',
    agentMessageBubble: true,
    userMessageBubble: true,
    // Raised bubbles: Touchpoint's style filter allows backgroundColor, border, radius and boxShadow
    // (no gradients or text colour), so depth comes from layered shadows.
    userMessageBubbleStyle: {
      backgroundColor: '#dcfce7', border: '1px solid rgba(22,163,74,0.35)',
      borderRadius: '18px', borderBottomRightRadius: '6px',
      boxShadow: '0 1px 2px rgba(21,128,61,0.18), 0 6px 14px -4px rgba(21,128,61,0.28), ' +
                 'inset 0 1px 0 rgba(255,255,255,0.85), inset 0 -2px 3px rgba(21,128,61,0.12)',
    },
    agentMessageBubbleStyle: {
      backgroundColor: '#dbeafe', border: '1px solid rgba(37,99,235,0.28)',
      borderRadius: '18px', borderBottomLeftRadius: '6px',
      boxShadow: '0 1px 2px rgba(30,64,175,0.16), 0 6px 14px -4px rgba(30,64,175,0.26), ' +
                 'inset 0 1px 0 rgba(255,255,255,0.85), inset 0 -2px 3px rgba(30,64,175,0.10)',
    },
    welcomeScreen: true,
    welcomeScreenLogo: true,
    showParticipantInfo: true,
    theme: {
      fontFamily: "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif",
      accent: '#1f6feb', accent20: 'rgba(31,111,235,0.2)',
      primary: '#111111', primary90: 'rgba(17,17,17,0.9)', primary80: 'rgba(17,17,17,0.8)',
      primary60: 'rgba(17,17,17,0.72)', primary40: 'rgba(17,17,17,0.4)', primary20: 'rgba(17,17,17,0.2)',
      primary10: 'rgba(17,17,17,0.14)', primary5: 'rgba(17,17,17,0.05)', primary1: 'rgba(17,17,17,0.01)',
      secondary: '#ffffff', secondary90: '#f6f9ff', secondary80: '#eef4ff', secondary60: '#e5eeff',
      secondary40: '#dbe8ff', secondary20: '#eaf2ff', secondary10: '#f6f9ff', secondary5: '#fafcff', secondary1: '#ffffff',
      background: '#ffffff', overlay: 'rgba(0,0,0,0.35)',
      innerBorderRadius: '12px', outerBorderRadius: '18px',
    },
    modalityComponents: { ...register('QuickReplies', quickReplies), ...register('ReviewStatus', reviewStatus) },
  });
})();
