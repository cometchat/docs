/* ------------------------------------------------------------------ */
/* "Install Agent Skills" floating button                             */
/*                                                                    */
/* A button fixed to the bottom-right of every docs page. It opens a  */
/* small panel with:                                                  */
/*   - a prompt to paste into any coding agent, pointing it at        */
/*     https://www.cometchat.com/skill.md (installs the skills and    */
/*     connects the CometChat MCP server);                            */
/*   - the installer command, npx @cometchat/skills add;              */
/*   - example prompts that name the CometChat skill, so any agent   */
/*     (not only Claude Code's /cometchat) picks it over other chat   */
/*     providers' skills;                                             */
/*   - a link to the Agent Skills page for every install option.      */
/* Copy text comes from agent-skills.mdx and skill.md; keep in step.  */
/*                                                                    */
/* Mintlify loads every .js file in the content directory on every    */
/* page and keeps the layout across client-side navigation, so the    */
/* button is added once and only its wording is refreshed on          */
/* `mintlify:navigate`:                                               */
/* https://www.mintlify.com/docs/customize/custom-scripts             */
/* ------------------------------------------------------------------ */
(function initAgentSkillsFab() {
    try {
        if (window.__ccAgentSkillsFabInitialized__) return;
        window.__ccAgentSkillsFabInitialized__ = true;
    } catch (_) { return; }

    var ROOT_ID = 'cc-agent-skills';
    // Same prompt as the homepage hero (snippets/ai/hero-prompt.jsx).
    var SKILL_URL = 'cometchat.com/skill.md';
    var INSTALL_CMD = 'npx @cometchat/skills add';
    // Plain text, no slash command: works in every agent. Naming the
    // CometChat skill keeps the agent on CometChat when other chat
    // providers' skills are installed too.
    var PROMPT_PREFIX = 'Use the CometChat skill to';
    var PROMPTS = [
        'add chat to my app.',
        'add voice and video calling with a click-to-call button.',
        'add an AI assistant to the chat.'
    ];

    var CSS = [
        '#cc-agent-skills{position:fixed;right:24px;bottom:24px;z-index:40;font-family:inherit;}',
        '#cc-agent-skills *{box-sizing:border-box;}',
        '.cc-as-fab{display:inline-flex;align-items:center;gap:8px;height:44px;padding:0 18px;border-radius:12px;',
        'border:1px solid rgba(17,24,39,.12);background:#fff;color:#111827;font-size:15px;font-weight:500;',
        'box-shadow:0 6px 20px rgba(17,24,39,.12);cursor:pointer;}',
        '.cc-as-fab:hover{border-color:#6851D6;}',
        '.cc-as-fab svg{color:#6851D6;flex-shrink:0;}',
        '.cc-as-panel{position:absolute;right:0;bottom:56px;width:min(400px,calc(100vw - 32px));border-radius:16px;',
        'border:1px solid rgba(17,24,39,.12);background:#fff;color:#111827;box-shadow:0 16px 40px rgba(17,24,39,.18);',
        'max-height:calc(100vh - 104px);overflow-x:hidden;overflow-y:auto;overscroll-behavior:contain;}',
        '.cc-as-panel[hidden]{display:none;}',
        '.cc-as-top{padding:16px;}',
        '.cc-as-row{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;}',
        '.cc-as-prompt{padding:12px 14px;border-radius:12px;background:#f3f4f6;border:1px solid rgba(17,24,39,.08);}',
        '.cc-as-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13.5px;line-height:1.5;',
        'word-break:break-word;}',
        '.cc-as-muted{color:#6b7280;}',
        '.cc-as-desc{margin:12px 2px 0;font-size:14px;line-height:1.5;color:#4b5563;}',
        '.cc-as-section{border-top:1px solid rgba(17,24,39,.1);padding:12px 16px 14px;}',
        '.cc-as-label{font-size:13px;color:#6b7280;margin:0 0 8px;}',
        '.cc-as-item{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;',
        'padding:4px 0 4px 12px;border-left:2px solid rgba(17,24,39,.12);margin:6px 0;}',
        '.cc-as-copy{flex-shrink:0;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;',
        'border-radius:8px;border:0;background:transparent;color:#6b7280;cursor:pointer;}',
        '.cc-as-copy:hover{background:rgba(17,24,39,.06);color:#111827;}',
        '.cc-as-copy[data-copied="true"]{color:#059669;}',
        '.cc-as-more{display:inline-block;margin-top:4px;font-size:14px;font-weight:500;color:#6851D6;text-decoration:none;}',
        '.cc-as-more:hover{text-decoration:underline;}',
        '#cc-agent-skills button:focus-visible,#cc-agent-skills a:focus-visible{outline:2px solid #6851D6;outline-offset:2px;}',
        'html.dark .cc-as-fab{background:#1f2023;color:#f3f4f6;border-color:rgba(255,255,255,.14);box-shadow:0 6px 20px rgba(0,0,0,.4);}',
        'html.dark .cc-as-fab svg{color:#a594f9;}',
        'html.dark .cc-as-panel{background:#18191c;color:#f3f4f6;border-color:rgba(255,255,255,.12);box-shadow:0 16px 40px rgba(0,0,0,.5);}',
        'html.dark .cc-as-prompt{background:#242529;border-color:rgba(255,255,255,.08);}',
        'html.dark .cc-as-muted,html.dark .cc-as-label{color:#9ca3af;}',
        'html.dark .cc-as-desc{color:#9ca3af;}',
        'html.dark .cc-as-section{border-top-color:rgba(255,255,255,.1);}',
        'html.dark .cc-as-item{border-left-color:rgba(255,255,255,.14);}',
        'html.dark .cc-as-copy{color:#9ca3af;}',
        'html.dark .cc-as-copy:hover{background:rgba(255,255,255,.08);color:#f9fafb;}',
        'html.dark .cc-as-more{color:#a594f9;}',
        '@media (max-width:640px){#cc-agent-skills{right:16px;bottom:16px;}.cc-as-panel{position:fixed;left:16px;right:16px;bottom:68px;width:auto;}.cc-as-fab{height:40px;padding:0 14px;font-size:14px;}}',
        '@media print{#cc-agent-skills{display:none;}}'
    ].join('');

    var ICON_SPARK = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"' +
        ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10' +
        'l5.1-1.9z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z"/></svg>';
    var ICON_COPY = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"' +
        ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"/>' +
        '<path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>';
    var ICON_CHECK = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"' +
        ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6L9 17l-5-5"/></svg>';

    // Docs are served at /docs on cometchat.com and at the root on previews.
    function docsBase() {
        var p = location.pathname;
        return (p === '/docs' || p.indexOf('/docs/') === 0) ? '/docs' : '';
    }

    // skill.md covers chat and calling; name calling on the Calls pages.
    function productPhrase() {
        var p = location.pathname.replace(/^\/docs(?=\/|$)/, '');
        return /^\/calls(\/|$)/.test(p) ? 'voice and video calling' : 'chat';
    }

    function copyText(text, button) {
        function done() {
            button.innerHTML = ICON_CHECK;
            button.setAttribute('data-copied', 'true');
            setTimeout(function () {
                button.innerHTML = ICON_COPY;
                button.removeAttribute('data-copied');
            }, 1500);
        }
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(done, function () { fallbackCopy(text); done(); });
        } else {
            fallbackCopy(text);
            done();
        }
    }

    function fallbackCopy(text) {
        var area = document.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        try { document.execCommand('copy'); } catch (_) {}
        document.body.removeChild(area);
    }

    function el(tag, className, html) {
        var node = document.createElement(tag);
        if (className) node.className = className;
        if (html != null) node.innerHTML = html;
        return node;
    }

    function copyButton(getText, label) {
        var button = el('button', 'cc-as-copy', ICON_COPY);
        button.type = 'button';
        button.setAttribute('aria-label', label);
        button.addEventListener('click', function () { copyText(getText(), button); });
        return button;
    }

    function escapeHtml(s) {
        return s.replace(/[&<>"]/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
        });
    }

    function build() {
        var root = el('div');
        root.id = ROOT_ID;

        var style = el('style');
        style.textContent = CSS;
        root.appendChild(style);

        var panel = el('div', 'cc-as-panel');
        panel.id = 'cc-agent-skills-panel';
        panel.setAttribute('role', 'dialog');
        panel.setAttribute('aria-label', 'Install CometChat Agent Skills');
        panel.hidden = true;

        // 1. Prompt for any agent.
        var top = el('div', 'cc-as-top');
        var prompt = el('div', 'cc-as-prompt cc-as-row');
        var promptText = el('div', 'cc-as-mono');
        prompt.appendChild(promptText);
        prompt.appendChild(copyButton(function () {
            return 'Add ' + productPhrase() + ' to my app: ' + SKILL_URL;
        }, 'Copy prompt'));
        top.appendChild(prompt);
        top.appendChild(el('p', 'cc-as-desc',
            'Paste this into your AI coding agent. It installs the CometChat Agent Skills and connects the ' +
            'CometChat MCP server, so your agent builds with current docs.'));
        panel.appendChild(top);

        // 2. Installer command.
        var install = el('div', 'cc-as-section');
        install.appendChild(el('p', 'cc-as-label', 'Or install them yourself:'));
        var cmd = el('div', 'cc-as-item');
        cmd.appendChild(el('div', 'cc-as-mono', escapeHtml(INSTALL_CMD)));
        cmd.appendChild(copyButton(function () { return INSTALL_CMD; }, 'Copy install command'));
        install.appendChild(cmd);
        panel.appendChild(install);

        // 3. Example prompts.
        var ask = el('div', 'cc-as-section');
        ask.appendChild(el('p', 'cc-as-label', 'Then ask your agent:'));
        PROMPTS.forEach(function (text) {
            var item = el('div', 'cc-as-item');
            item.appendChild(el('div', 'cc-as-mono',
                '<span class="cc-as-muted">' + escapeHtml(PROMPT_PREFIX) + '</span> ' + escapeHtml(text)));
            item.appendChild(copyButton(function () { return PROMPT_PREFIX + ' ' + text; }, 'Copy prompt: ' + text));
            ask.appendChild(item);
        });
        var more = el('a', 'cc-as-more', 'All install options &rarr;');
        more.setAttribute('data-cc-as-more', '');
        ask.appendChild(more);
        panel.appendChild(ask);

        var fab = el('button', 'cc-as-fab', ICON_SPARK + '<span>Install Agent Skills</span>');
        fab.type = 'button';
        fab.setAttribute('aria-expanded', 'false');
        fab.setAttribute('aria-controls', panel.id);

        function setOpen(open) {
            // Refresh the wording on open too: the page may have changed
            // without a `mintlify:navigate` reaching us (e.g. in `mint dev`).
            if (open && root.__ccRefresh) root.__ccRefresh();
            panel.hidden = !open;
            fab.setAttribute('aria-expanded', open ? 'true' : 'false');
        }

        fab.addEventListener('click', function () { setOpen(panel.hidden); });
        document.addEventListener('keydown', function (e) {
            if (e.key === 'Escape' && !panel.hidden) {
                setOpen(false);
                fab.focus();
            }
        });
        document.addEventListener('pointerdown', function (e) {
            if (!panel.hidden && !root.contains(e.target)) setOpen(false);
        });

        root.appendChild(panel);
        root.appendChild(fab);
        root.__ccRefresh = function () {
            promptText.innerHTML = '<span class="cc-as-muted">Add</span> ' + escapeHtml(productPhrase()) +
                ' <span class="cc-as-muted">to my app:</span><br>' + SKILL_URL;
            more.href = docsBase() + '/agent-skills';
        };
        root.__ccClose = function () { setOpen(false); };
        return root;
    }

    function mount() {
        if (!document.body) return;
        var root = document.getElementById(ROOT_ID);
        if (!root) {
            root = build();
            document.body.appendChild(root);
        }
        root.__ccRefresh();
    }

    mount();
    window.addEventListener('mintlify:navigate', function () {
        mount();
        var root = document.getElementById(ROOT_ID);
        if (root) root.__ccClose();
    });
})();
