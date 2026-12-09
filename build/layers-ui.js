    function buildLayersUi(controller) {
      const { bodyEl, api } = controller;
      const doc = bodyEl.ownerDocument;
      const colors = bodyEl.querySelector('.mix-area-header > .color-indicators');
      const tools = doc.createElement('div');
      tools.className = 'cfs-mix-tools';
      tools.innerHTML = `
        <button type="button" class="tool-btn cfs-layers-trigger" aria-controls="cfs-layers" aria-expanded="false">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor"
            stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
            <path d="M2 5.5 8 2.5l6 3-6 3zM2 8l6 3 6-3M2 10.5l6 3 6-3"/>
          </svg>
        </button>
        <section id="cfs-layers" class="cfs-layers" hidden></section>`;
      const trigger = tools.querySelector('button');
      const panel = tools.querySelector('section');
      colors.before(tools);
      tools.insertBefore(colors, panel);
      let dragged = null;
      let renaming = null;
      let expanded = false;
      const EYE = 'width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"';
      const EYE_OPEN = `<svg ${EYE}><path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z"/><circle cx="8" cy="8" r="2"/></svg>`;
      const icon = paths => `<svg ${EYE}>${paths}</svg>`;
      const ICONS = {
        add: icon('<path d="M8 3v10M3 8h10"/>'),
        close: icon('<path d="M4 4l8 8M12 4l-8 8"/>'),
        up: icon('<path d="M8 12.5v-9M4 7l4-4 4 4"/>'),
        down: icon('<path d="M8 3.5v9M4 9l4 4 4-4"/>'),
        copy: icon('<rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5V4A1.5 1.5 0 0 0 9 2.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5"/>'),
        lock: icon('<rect x="3.5" y="7" width="9" height="6.5" rx="1.5"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"/>'),
        unlock: icon('<rect x="3.5" y="7" width="9" height="6.5" rx="1.5"/><path d="M5.5 7V5a2.5 2.5 0 0 1 4.8-1"/>'),
        delete: icon('<path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5"/>'),
        chevron: icon('<path d="M4.5 6.5 8 10l3.5-3.5"/>'),
        save: icon('<path d="M8 2.5v8M4.5 7.5 8 11l3.5-3.5M3 13.5h10"/>'),
        open: icon('<path d="M2.5 4.5h4L8 6h5.5v6.5h-11z"/>'),
        fresh: icon('<path d="M4 2.5h5.5L12 5v8.5H4z"/><path d="M9.5 2.5V5H12"/>'),
      };
      const EYE_SHUT =`<svg ${EYE}><path d="M2 6.5s2.2 3 6 3 6-3 6-3M4 8.6 3 10.2M8 9.5v1.8M12 8.6l1 1.6"/></svg>`;

      // Every mode the runtime accepts needs a name here; a missing one is a bug.
      // The menu offers only blend modes: its "Normal" is the push layer (KM pigment that the
      // brush can push into the layers below). The other pigment modes (km, plain RGB normal)
      // stay in the runtime but are listed only for a layer that already uses one.
      function mixModes(word) {
        const names = {
          push: [word('Normal', '正常'), '',
            word('The brush mixes and smears the visible layers below as if on one canvas; this layer keeps the result',
              '画笔把下方可见图层当作同一张画布来混色、推色，结果存在本层')],
          km: [word('KM pigment (legacy)', 'KM颜料叠加（旧）'), '',
            word('Painted on its own; its pigment mixes with the layers below when shown',
              '单独绘画；显示时颜料与下方图层按 KM 混色')],
          normal: [word('RGB normal (legacy)', 'RGB正常（旧）'), ''],
          darken: [word('Darken', '变暗')],
          multiply: [word('Multiply', '正片叠底')],
          'color-burn': [word('Color Burn', '颜色加深')],
          lighten: [word('Lighten', '变亮')],
          screen: [word('Screen', '滤色')],
          'color-dodge': [word('Color Dodge', '颜色减淡')],
          add: [word('Add', '添加')],
          overlay: [word('Overlay', '叠加')],
          'soft-light': [word('Soft Light', '柔光')],
          'hard-light': [word('Hard Light', '强光')],
          difference: [word('Difference', '差值')],
          exclusion: [word('Exclusion', '排除')],
          hue: [word('Hue', '色相')],
          saturation: [word('Saturation', '饱和度')],
          color: [word('Color', '颜色')],
          luminosity: [word('Luminosity', '明度')],
        };
        const modes = api.layerMixModes();
        const missing = modes.filter(mode => !names[mode]);
        if (missing.length) throw new Error('Layer panel lacks names for mix modes: ' + missing.join(', '));
        const rgbTitle = word('Strokes mix as pigment within this layer; the layer is blended onto the layers below (paper included)',
          '本层内的笔触照常按颜料混色；整层再按这个模式叠到下方图层（含纸面）上');
        const legacy = api.layerLegacyMixModes();
        if (!modes.includes('push')) throw new Error('Layer runtime lacks the push mode the panel treats as Normal');
        return {
          offered: Object.keys(names).filter(mode => !legacy.includes(mode) && modes.includes(mode)),
          legacy,
          label: mode => names[mode][0],
          badge: mode => names[mode][1] ?? names[mode][0],
          title: mode => names[mode][2] || rgbTitle,
        };
      }

      function render() {
        const zh = api.getLanguage() === 'zh';
        const word = (en, cn) => zh ? cn : en;
        const label = word('Layers', '图层');
        trigger.setAttribute('aria-label', label);
        trigger.title = label;
        panel.setAttribute('aria-label', label);
        if (panel.hidden) return;
        const state = api.state().layers;
        if (!state) return;
        const activeElement = bodyEl.getRootNode().activeElement;
        const focus = panel.contains(activeElement) ? activeElement.dataset.layerControl : null;
        const scroll = panel.querySelector('.cfs-layer-list')?.scrollTop || 0;

        function edit(action, id, value) {
          if (!api.layerEdit(action, id, value)) return false;
          controller.agentDirty = false;
          schedulePush(controller, 0);
          return true;
        }

        // An icon-only button carries its meaning in the title and aria-label.
        function button(text, description, key, handler, disabled = false, glyph = '') {
          const node = doc.createElement('button');
          node.type = 'button';
          if (glyph) node.innerHTML = glyph;
          if (text) node.append(text);
          if (glyph && !text) node.className = 'cfs-layer-icon';
          node.title = description;
          node.setAttribute('aria-label', description);
          node.dataset.layerControl = key;
          node.disabled = disabled;
          node.addEventListener('click', handler);
          return node;
        }

        // Asked once, in the panel's own dialog: after that nothing stops the fresh start,
        // locked layers included. Undo still brings everything back.
        function confirmFresh() {
          const root = bodyEl.getRootNode();
          root.querySelector('[data-cfs-fresh]')?.remove();
          const modal = doc.createElement('div');
          modal.className = 'mpx-modal';
          modal.dataset.cfsFresh = '';
          modal.innerHTML = '<div class="mpx-modal-card" role="dialog" aria-modal="true" aria-labelledby="cfs-fresh-title" tabindex="-1">'
            + '<header class="mpx-modal-head"><h3 id="cfs-fresh-title"></h3></header>'
            + '<div class="mpx-modal-body"><p class="cfs-fresh-text"></p></div>'
            + '<footer class="mpx-actions"><button type="button" data-mpx-cancel></button><button type="button" data-mpx-apply></button></footer></div>';
          modal.querySelector('h3').textContent = word('Start a new canvas?', '新建画布？');
          modal.querySelector('.cfs-fresh-text').textContent = word(
            'Every layer, locked ones included, and the selection are cleared, leaving one blank layer. Undo brings them back.',
            '所有图层（包括锁定的）和选区都会清掉，只留一个空白图层。撤销可以找回。');
          modal.querySelector('[data-mpx-cancel]').textContent = word('Cancel', '取消');
          modal.querySelector('[data-mpx-apply]').textContent = word('Start over', '重新开始');
          const dismiss = () => modal.remove();
          modal.addEventListener('click', (event) => { if (event.target === modal) dismiss(); });
          modal.addEventListener('keydown', (event) => {
            if (event.key === 'Escape') { event.stopPropagation(); dismiss(); }
          });
          modal.querySelector('[data-mpx-cancel]').addEventListener('click', dismiss);
          modal.querySelector('[data-mpx-apply]').addEventListener('click', () => {
            const problem = api.layerEditProblem('reset', undefined, true);
            // Already one blank layer: nothing to replace, but the selection still goes.
            if (problem && problem !== 'unchanged') {
              panelNotice(bodyEl, word('The canvas is busy; try again when the stroke ends.', '画布正忙，等这一笔画完再试。'));
              return;
            }
            if (!problem && !edit('reset', undefined, true)) return;
            // A selection left over from the old picture would silently clip the new one.
            api.setMask(null);
            if (controller.maskRelease) controller.maskRelease.hidden = true;
            dismiss();
          });
          root.appendChild(modal);
          modal.querySelector('[data-mpx-apply]').focus({ preventScroll: true });
        }

        const modes = mixModes(word);
        const heading = doc.createElement('header');
        const caption = doc.createElement('strong');
        caption.textContent = label;
        heading.append(caption, button('', word('Add layer', '添加图层'), 'add', () => edit('add'),
          state.items.length >= state.limit, ICONS.add));
        heading.append(button('', word('Close layers', '关闭图层'), 'close', close, false, ICONS.close));

        const list = doc.createElement('div');
        list.className = 'cfs-layer-list';
        const rows = [...state.items].reverse();
        for (const [displayIndex, layer] of rows.entries()) {
          const index = rows.length - 1 - displayIndex;
          const { id } = layer;
          const row = doc.createElement('div');
          row.className = 'cfs-layer-row';
          const selected = id === state.active;
          row.dataset.active = selected;
          const select = button('', layer.name, 'select-' + id, () => edit('select', id));
          select.className = 'cfs-layer-select';
          select.draggable = true;
          select.setAttribute('aria-pressed', selected);
          const thumb = doc.createElement('span');
          thumb.className = 'cfs-layer-thumb';
          const preview = api.layerThumbnail(id);
          if (preview) thumb.appendChild(preview);
          // Locked shows beside the name; the blend mode is its own button (below).
          const indicator = doc.createElement('small');
          if (layer.locked) indicator.innerHTML = ICONS.lock;
          // Procreate's "N": names the blend mode when it is not Normal, and opens
          // this layer's drawer (opacity, blend mode, actions) under its row.
          const open = selected && expanded;
          const details = button(modes.badge(layer.mix),
            word('Blend mode and opacity: ', '混合模式与不透明度：') + modes.label(layer.mix),
            selected ? 'details' : 'details-' + id, () => {
              expanded = !open;
              if (selected || !edit('select', id)) render();
            }, false, ICONS.chevron);
          details.className = 'cfs-layer-mode';
          details.setAttribute('aria-expanded', String(open));
          // Renaming swaps the row's button for a text field, which a button may not contain.
          const naming = renaming === id;
          let name;
          if (naming) {
            name = doc.createElement('input');
            name.type = 'text';
            name.value = layer.name;
            name.maxLength = 64;
            name.dataset.layerControl = 'name';
            name.setAttribute('aria-label', word('Layer name', '图层名称'));
            const finish = commit => {
              if (renaming !== id) return;
              renaming = null;
              if (!commit || !edit('rename', id, name.value)) render();
            };
            name.addEventListener('keydown', event => {
              if (event.key === 'Enter') finish(true);
              if (event.key === 'Escape') { event.stopPropagation(); finish(false); }
            });
            name.addEventListener('blur', () => finish(true));
          } else {
            name = doc.createElement('span');
            name.className = 'cfs-layer-name';
            name.textContent = layer.name;
            select.title = word('Double-click to rename', '双击改名');
            select.append(thumb, name, indicator);
          }
          select.addEventListener('dblclick', () => {
            renaming = id;
            render();
            panel.querySelector('[data-layer-control="name"]')?.select();
          });
          select.addEventListener('dragstart', event => {
            dragged = id;
            event.dataTransfer.setData('text/plain', String(id));
            event.dataTransfer.effectAllowed = 'move';
          });
          select.addEventListener('dragend', () => { dragged = null; });
          row.addEventListener('dragover', event => {
            if (dragged !== null && dragged !== id) event.preventDefault();
          });
          row.addEventListener('drop', event => {
            if (dragged === null) return;
            event.preventDefault();
            edit('move', dragged, index);
            dragged = null;
          });

          // An eye toggle, as in Photoshop and Procreate; a checkbox read as "select this layer".
          const visibility = doc.createElement('button');
          visibility.type = 'button';
          visibility.className = 'cfs-layer-eye';
          visibility.innerHTML = layer.visible ? EYE_OPEN : EYE_SHUT;
          visibility.dataset.layerControl = 'visible-' + id;
          visibility.setAttribute('aria-pressed', String(layer.visible));
          visibility.setAttribute('aria-label', word('Show ' + layer.name, '显示' + layer.name));
          visibility.title = layer.visible ? word('Hide layer', '隐藏图层') : word('Show layer', '显示图层');
          visibility.addEventListener('click', () => edit('visible', id));
          row.dataset.hidden = String(!layer.visible);
          if (naming) {
            const field = doc.createElement('div');
            field.className = 'cfs-layer-select';
            field.append(thumb, name, indicator);
            row.append(field, details, visibility);
          } else row.append(select, details, visibility);
          list.appendChild(row);
          if (open) list.appendChild(drawer(layer, index, rows.length));
        }

        // The drawer of the active layer: blend mode, opacity and the layer actions.
        // It stays shut until asked for, so the list reads as a plain stack of layers.
        function drawer(layer, index, count) {
        const { id } = layer;
        const controls = doc.createElement('div');
        controls.className = 'cfs-layer-controls';
        const opacity = doc.createElement('label');
        const slider = doc.createElement('input');
        slider.type = 'range';
        slider.min = '0';
        slider.max = '100';
        slider.value = String(Math.round(layer.opacity * 100));
        slider.dataset.layerControl = 'opacity';
        slider.setAttribute('aria-label', word('Layer opacity', '图层不透明度'));
        const value = doc.createElement('output');
        const updateValue = () => { value.textContent = slider.value + '%'; };
        updateValue();
        slider.addEventListener('input', updateValue);
        slider.addEventListener('change', () => edit('opacity', id, Number(slider.value) / 100));
        opacity.append(word('Opacity', '不透明度'), slider, value);
        const mix = doc.createElement('select');
        mix.dataset.layerControl = 'mix';
        mix.setAttribute('aria-label', word('Layer mixing mode', '图层混合模式'));
        // A layer on a hidden legacy mode (old file, agent call) still shows it instead of a wrong pick.
        const offered = modes.legacy.includes(layer.mix) ? [layer.mix, ...modes.offered] : modes.offered;
        for (const mode of offered) {
          const option = doc.createElement('option');
          option.value = mode;
          option.textContent = modes.label(mode);
          option.title = modes.title(mode);
          mix.appendChild(option);
        }
        mix.value = layer.mix;
        mix.title = modes.title(layer.mix);
        mix.addEventListener('change', () => edit('mix', id, mix.value));
        controls.append(mix, opacity);
        const actions = doc.createElement('div');
        actions.className = 'cfs-layer-actions';
        actions.append(
          button('', word('Move layer up', '上移图层'), 'up', () => edit('move', id, index + 1), index === count - 1, ICONS.up),
          button('', word('Move layer down', '下移图层'), 'down', () => edit('move', id, index - 1), index === 0, ICONS.down),
          button('', word('Duplicate layer', '复制图层'), 'copy', () => edit('duplicate', id), count >= state.limit, ICONS.copy),
          button('', layer.locked ? word('Unlock layer', '解锁图层') : word('Lock layer', '锁定图层'),
            'lock', () => edit('locked', id), false, layer.locked ? ICONS.lock : ICONS.unlock),
          button('', word('Delete layer', '删除图层'), 'delete',
            () => edit('delete', id), count === 1 || layer.locked, ICONS.delete)
        );
        actions.querySelector('[data-layer-control="lock"]').setAttribute('aria-pressed', String(layer.locked));
        actions.querySelector('[data-layer-control="delete"]').classList.add('cfs-layer-danger');
        controls.append(actions);
        return controls;
        }

        // ---- project files
        // Projects live in one folder the panel remembers. The system's own file dialog
        // cannot draw a thumbnail for a format it does not know, so saving and opening
        // happen in the panel's dialogs, which show that folder with its thumbnails; the
        // host reads and writes it. A file elsewhere is still reached through the
        // system dialog.
        const describe = word('Chubby Fish project', '肥鱼画室项目');
        const ELSEWHERE = { id: 'cfs-project', types: [{ description: describe, accept: { 'application/x-chubby-fish-project': ['.cfs'] } }] };
        const projectFolder = () => (controller.settings || {}).projectDir || '';
        const reasonOf = (error) => String(error && error.message || error);

        /** Ask the host about the project folder; a refusal comes back as an Error. */
        const projects = async (payload) => {
          let reply = null;
          try {
            const response = await fetch('/mpx/canvas/projects', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ dir: projectFolder(), ...payload }),
            });
            reply = await response.json();
          } catch (error) {
            throw new Error(word('the host did not answer', '宿主没有回应'));
          }
          if (!reply || (!reply.ok && reply.reason !== 'exists')) throw new Error((reply && reply.reason) || word('the host did not answer', '宿主没有回应'));
          return reply;
        };

        /** A small PNG of the painting, from the full-size picture of it. */
        const thumbnailOf = (dataUrl) => new Promise((resolve, reject) => {
          const image = new window.Image();
          image.onload = () => {
            const scale = Math.min(1, 320 / Math.max(image.width, image.height));
            const small = doc.createElement('canvas');
            small.width = Math.max(1, Math.round(image.width * scale));
            small.height = Math.max(1, Math.round(image.height * scale));
            small.getContext('2d').drawImage(image, 0, 0, small.width, small.height);
            resolve(api.projectFile.bytesOfDataUrl(small.toDataURL('image/png')));
          };
          image.onerror = () => reject(new Error(word('the canvas could not be read', '读不到画布')));
          image.src = dataUrl;
        });

        /** Load a project file's bytes into the canvas. Returns whether it loaded. */
        const openProjectBytes = async (bytes) => {
          try {
            const imported = await api.importProject(await api.projectFile.unpack(bytes));
            if (imported) {
              controller.agentDirty = false;
              schedulePush(controller, 0);
              return true;
            }
            panelNotice(bodyEl, word('Finish the current stroke before opening a project.', '请先结束当前笔触，再打开项目。'));
          } catch (error) {
            console.warn('[mpx] project import failed', error);
            panelNotice(bodyEl, word('Could not open this project: ', '打不开这个项目：') + reasonOf(error));
          }
          return false;
        };

        /**
         * The frame both project dialogs share: a title, the folder with its buttons, a
         * body, and a foot.
         * @returns {{ modal, body, foot, status, dismiss, onFolder }} onFolder is set by the
         *   caller and runs after the folder changed.
         */
        const projectFrame = (title) => {
          const root = bodyEl.getRootNode();
          root.querySelector('[data-cfs-projects]')?.remove();
          const modal = doc.createElement('div');
          modal.className = 'mpx-modal';
          modal.dataset.cfsProjects = '';
          modal.innerHTML = '<div class="mpx-modal-card cfs-projects-card" role="dialog" aria-modal="true" aria-labelledby="cfs-projects-title" tabindex="-1">'
            + '<header class="mpx-modal-head"><h3 id="cfs-projects-title"></h3></header>'
            + '<div class="cfs-projects-folder"><p class="mpx-path" data-cfs-folder></p>'
            + '<div class="cfs-projects-folder-btns"><button type="button" class="mpx-pick-btn" data-cfs-folder-pick></button>'
            + '<button type="button" class="mpx-pick-btn" data-cfs-folder-open></button></div></div>'
            + '<div class="mpx-modal-body" data-cfs-body></div>'
            + '<p class="cfs-projects-status" data-cfs-status role="status"></p>'
            + '<footer class="mpx-actions" data-cfs-foot></footer></div>';
          modal.querySelector('h3').textContent = title;
          const frame = {
            modal,
            body: modal.querySelector('[data-cfs-body]'),
            foot: modal.querySelector('[data-cfs-foot]'),
            status: modal.querySelector('[data-cfs-status]'),
            folder: modal.querySelector('[data-cfs-folder]'),
            dismiss: () => modal.remove(),
            onFolder: () => {},
          };
          const pick = modal.querySelector('[data-cfs-folder-pick]');
          const show = modal.querySelector('[data-cfs-folder-open]');
          pick.textContent = word('Change folder…', '换文件夹…');
          show.textContent = word('Show in file manager', '在文件夹中显示');
          pick.addEventListener('click', async () => {
            const picker = controller.ctx && controller.ctx.uiWorkspace;
            if (!picker || typeof picker.pickDirectory !== 'function') {
              frame.status.textContent = word('This app offers no folder picker, so the folder cannot be changed here.', '这个环境没有目录选择器，这里换不了文件夹。');
              return;
            }
            try {
              const picked = await picker.pickDirectory();
              if (typeof picked !== 'string' || !picked) return;
              controller.settings = Object.assign({}, controller.settings, { projectDir: picked });
              saveSettings(controller.settings);
              frame.status.textContent = '';
              frame.onFolder();
            } catch (error) {
              frame.status.textContent = word('The folder picker failed: ', '目录选择器出错：') + reasonOf(error);
            }
          });
          show.addEventListener('click', async () => {
            const reply = await openRecordFolder(frame.folder.textContent);
            if (!reply || !reply.ok) frame.status.textContent = word('Could not open the folder: ', '打开文件夹失败：') + ((reply && reply.reason) || word('the host did not answer', '宿主没有回应'));
          });
          modal.addEventListener('click', (event) => { if (event.target === modal) frame.dismiss(); });
          modal.addEventListener('keydown', (event) => {
            // Keys typed here are for this dialog, not shortcuts for the canvas under it.
            event.stopPropagation();
            if (event.key === 'Escape') frame.dismiss();
          });
          root.appendChild(modal);
          modal.querySelector('.mpx-modal-card').focus();
          return frame;
        };
        const footButton = (frame, text, key, run, primary = false) => {
          const node = doc.createElement('button');
          node.type = 'button';
          node.textContent = text;
          node.dataset.cfsProjectsAction = key;
          if (primary) node.setAttribute('data-mpx-apply', '');
          node.addEventListener('click', run);
          frame.foot.append(node);
          return node;
        };

        /** Fill a dialog's body with the folder's projects, thumbnails arriving one by one. */
        const showProjects = async (frame, onPick) => {
          frame.body.replaceChildren();
          let listing;
          try {
            listing = await projects({ action: 'list' });
          } catch (error) {
            frame.folder.textContent = projectFolder();
            frame.status.textContent = word('Could not read the folder: ', '读不了这个文件夹：') + reasonOf(error);
            return [];
          }
          frame.folder.textContent = listing.dir;
          if (!listing.items.length) {
            const empty = doc.createElement('p');
            empty.className = 'cfs-projects-empty';
            empty.textContent = word('No projects in this folder yet.', '这个文件夹里还没有项目。');
            frame.body.append(empty);
            return [];
          }
          const grid = doc.createElement('div');
          grid.className = 'cfs-project-grid';
          const cards = listing.items.map((item) => {
            const card = doc.createElement('button');
            card.type = 'button';
            card.className = 'cfs-project';
            card.dataset.cfsProject = item.name;
            card.title = item.name;
            const picture = doc.createElement('span');
            picture.className = 'cfs-project-picture';
            const name = doc.createElement('span');
            name.className = 'cfs-project-name';
            name.textContent = item.name.replace(/\.cfs$/i, '');
            const when = doc.createElement('span');
            when.className = 'cfs-project-when';
            when.textContent = new Date(item.modified).toLocaleString(zh ? 'zh-CN' : 'en', { dateStyle: 'medium', timeStyle: 'short' });
            card.append(picture, name, when);
            card.addEventListener('click', () => onPick(item, card));
            return { item, card, picture };
          });
          grid.append(...cards.map((entry) => entry.card));
          frame.body.append(grid);
          if (listing.hidden) {
            const more = doc.createElement('p');
            more.className = 'cfs-projects-empty';
            more.textContent = word('{n} older projects are not shown.', '还有 {n} 个更早的项目没显示。').replace('{n}', listing.hidden);
            frame.body.append(more);
          }
          // One after another, and only while this dialog is still the one on screen.
          (async () => {
            for (const { item, picture } of cards) {
              if (!frame.modal.isConnected || !picture.isConnected) return;
              try {
                const reply = await projects({ action: 'thumbnail', name: item.name });
                if (reply.thumbnail) {
                  const image = doc.createElement('img');
                  image.alt = '';
                  image.src = reply.thumbnail;
                  picture.replaceChildren(image);
                } else picture.textContent = word('older file, no preview', '旧格式，无预览');
              } catch (error) {
                picture.textContent = word('cannot be read', '读不出来');
                picture.title = reasonOf(error);
              }
            }
          })();
          return listing.items;
        };

        const saveProject = () => {
          const project = api.project();
          if (!project) {
            panelNotice(bodyEl, word('Finish the current stroke before saving.', '请先结束当前笔触，再保存。'));
            return;
          }
          // Taken now, with the project: the painting may move on while the dialog is open.
          if (api.flush) api.flush();
          const preview = api.snapshot('image/png');
          const packed = async () => {
            if (!preview) throw new Error(word('the canvas could not be read', '读不到画布'));
            return api.projectFile.pack(project, await thumbnailOf(preview));
          };
          const frame = projectFrame(word('Save project', '保存项目'));
          const field = doc.createElement('div');
          field.className = 'mpx-field mpx-field-col';
          const label = doc.createElement('label');
          label.textContent = word('Name', '名称');
          const input = doc.createElement('input');
          input.type = 'text';
          input.className = 'cfs-project-name-input';
          input.dataset.cfsProjectName = '';
          input.maxLength = 120;
          input.value = 'chubby-fish-' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19).replace('T', ' ');
          label.htmlFor = input.id = 'cfs-project-name';
          field.append(label, input);
          const listHost = doc.createElement('div');
          const refresh = async () => {
            const view = { ...frame, body: listHost };
            // Picking an existing project means "save over this one": take its name.
            await showProjects(view, (item) => { input.value = item.name.replace(/\.cfs$/i, ''); confirmed = null; saveBtn.textContent = saveWord; input.focus(); });
            if (confirmed !== target()) saveBtn.textContent = saveWord;
          };
          frame.body.append(field, listHost);
          const saveWord = word('Save', '保存');
          // The file the user was told is taken, as folder and name: only a second press on
          // that same file replaces it, not on another name or in another folder.
          let confirmed = null;
          const target = () => frame.folder.textContent + '\n' + input.value.trim();
          let busy = false;
          footButton(frame, word('Save elsewhere…', '存到别处…'), 'elsewhere', async () => {
            const done = await saveThroughDialog(bodyEl, {
              ...ELSEWHERE,
              name: input.value.trim() + api.projectFile.suffix,
              blob: async () => new Blob([await packed()], { type: 'application/x-chubby-fish-project' }),
            });
            if (done) frame.dismiss();
          });
          footButton(frame, word('Cancel', '取消'), 'cancel', frame.dismiss);
          const saveBtn = footButton(frame, saveWord, 'save', async () => {
            if (busy) return;
            busy = true;
            saveBtn.disabled = true;
            frame.status.textContent = word('Saving…', '保存中…');
            try {
              const data = await blobToBase64(new Blob([await packed()]));
              const asked = target();
              const reply = await projects({ action: 'save', name: input.value, data, overwrite: confirmed === asked });
              if (reply.reason === 'exists') {
                // Said, and asked for again: a second press on the same name replaces it.
                confirmed = asked;
                // Typed on while the answer was coming: that answer is about another name.
                if (target() !== asked) return;
                saveBtn.textContent = word('Replace', '覆盖');
                frame.status.textContent = word('{name} already exists. Press Replace to save over it, or change the name.', '已经有 {name} 了。点“覆盖”替换它，或者换个名字。').replace('{name}', reply.name);
              } else {
                frame.dismiss();
                panelNotice(bodyEl, word('Saved: ', '已保存：') + reply.name);
              }
            } catch (error) {
              console.error('[mpx] project save failed', error);
              frame.status.textContent = word('Could not save the project: ', '项目没存成：') + reasonOf(error);
            } finally {
              busy = false;
              saveBtn.disabled = false;
            }
          }, true);
          input.addEventListener('input', () => { confirmed = null; saveBtn.textContent = saveWord; frame.status.textContent = ''; });
          input.addEventListener('keydown', (event) => { if (event.key === 'Enter') saveBtn.click(); });
          frame.onFolder = refresh;
          refresh();
          input.focus();
          input.select();
        };

        const picker = doc.createElement('input');
        picker.type = 'file';
        picker.accept = '.cfs';
        picker.hidden = true;
        // Resolved by whichever dialog asked for a file from elsewhere.
        let pickedElsewhere = () => {};
        picker.addEventListener('change', async () => {
          const file = picker.files[0];
          // Cleared so that picking the same file twice still fires a change.
          picker.value = '';
          if (file) pickedElsewhere(new Uint8Array(await file.arrayBuffer()));
        });
        /** A project file from outside the folder, through the system's dialog. */
        const browseElsewhere = async (onBytes) => {
          if (!hasFileDialogs()) {
            sayNoFileDialogs(bodyEl);
            pickedElsewhere = onBytes;
            picker.click();
            return;
          }
          let handles;
          try {
            handles = await window.showOpenFilePicker(ELSEWHERE);
          } catch (error) {
            if (error?.name === 'AbortError') return;
            console.error('[mpx] project open dialog failed', error);
            panelNotice(bodyEl, word('Could not open the file dialog: ', '打不开文件对话框：') + reasonOf(error));
            return;
          }
          onBytes(new Uint8Array(await (await handles[0].getFile()).arrayBuffer()));
        };

        const openProject = () => {
          const frame = projectFrame(word('Open project', '打开项目'));
          let busy = false;
          const load = async (bytes) => { if (await openProjectBytes(bytes)) frame.dismiss(); };
          const refresh = () => showProjects(frame, async (item, card) => {
            if (busy) return;
            busy = true;
            card.setAttribute('aria-busy', 'true');
            frame.status.textContent = word('Opening…', '打开中…');
            try {
              const reply = await projects({ action: 'read', name: item.name });
              await load(api.projectFile.bytesOfDataUrl('data:;base64,' + reply.data));
              frame.status.textContent = '';
            } catch (error) {
              console.error('[mpx] project read failed', error);
              frame.status.textContent = word('Could not open the project: ', '打不开这个项目：') + reasonOf(error);
            } finally {
              busy = false;
              card.removeAttribute('aria-busy');
            }
          });
          footButton(frame, word('Browse elsewhere…', '浏览别处…'), 'elsewhere', () => browseElsewhere(load));
          footButton(frame, word('Cancel', '取消'), 'cancel', frame.dismiss);
          frame.onFolder = refresh;
          refresh();
        };

        const files = doc.createElement('div');
        files.className = 'cfs-layer-actions';
        files.append(
          button(word('New canvas', '新画布'), word('Start over on one blank layer; undo brings the layers back', '从只有一个空白图层的画布重新开始；撤销可以找回原来的图层'),
            'fresh', confirmFresh, false, ICONS.fresh),
          button(word('Save project', '保存项目'), word('Save as an editable .cfs project, layers kept', '保存为可编辑的 .cfs 项目（保留图层）'),
            'export', saveProject, false, ICONS.save),
          button(word('Open project', '打开项目'), word('Open a saved .cfs project', '打开保存过的 .cfs 项目'),
            'import', openProject, false, ICONS.open),
          picker,
        );
        files.classList.add('cfs-layer-files');
        panel.replaceChildren(heading, list, files);
        // Its height changes with the drawer and the number of layers.
        place();
        list.scrollTop = scroll;
        if (focus) {
          const control = [...panel.querySelectorAll('[data-layer-control]')]
            .find(node => node.dataset.layerControl === focus && !node.disabled);
          (control || panel.querySelector('[aria-pressed="true"]'))?.focus({ preventScroll: true });
        }
      }

      function close() {
        panel.hidden = true;
        trigger.setAttribute('aria-expanded', 'false');
        trigger.focus();
      }

      // The panel can be dragged by its header to anywhere inside the studio, so it
      // need not sit over the part of the canvas being painted. It is kept inside the
      // studio's edges (and snaps onto one it comes close to), remembers where it was
      // left, and returns to its place under the button on a double-click.
      const PLACE_KEY = 'mpx:layers-panel:v1';
      const SNAP = 10;
      let offset = { x: 0, y: 0 };
      try {
        const saved = JSON.parse(localStorage.getItem(PLACE_KEY));
        if (Number.isFinite(saved?.x) && Number.isFinite(saved?.y)) offset = { x: saved.x, y: saved.y };
      } catch (_error) {}
      function place(next = offset) {
        if (panel.hidden) return;
        panel.style.transform = `translate(${next.x}px, ${next.y}px)`;
        const box = panel.getBoundingClientRect();
        const room = bodyEl.getBoundingClientRect();
        // The studio may be zoomed: screen pixels to the panel's own.
        const scale = box.width / panel.offsetWidth || 1;
        let { x, y } = next;
        if (box.left < room.left + SNAP) x += (room.left - box.left) / scale;
        else if (box.right > room.right - SNAP) x += (room.right - box.right) / scale;
        if (box.top < room.top + SNAP) y += (room.top - box.top) / scale;
        else if (box.bottom > room.bottom - SNAP) y += (room.bottom - box.bottom) / scale;
        offset = { x: Math.round(x), y: Math.round(y) };
        panel.style.transform = `translate(${offset.x}px, ${offset.y}px)`;
      }
      const remember = () => { try { localStorage.setItem(PLACE_KEY, JSON.stringify(offset)); } catch (_error) {} };
      const onHeader = event => event.target.closest('header') && !event.target.closest('button');
      let drag = null;
      let pressed = 0;
      panel.addEventListener('pointerdown', event => {
        if (event.button !== 0 || !onHeader(event)) return;
        // Capturing the pointer keeps dblclick from reaching the header, so a second
        // press soon after the first is read here as the double-click.
        // Only a press that did not drag counts as the first (see drop).
        const again = pressed && event.timeStamp - pressed < 400;
        pressed = 0;
        if (again) {
          place({ x: 0, y: 0 });
          remember();
          event.preventDefault();
          return;
        }
        const scale = panel.getBoundingClientRect().width / panel.offsetWidth || 1;
        drag = { id: event.pointerId, x: event.clientX, y: event.clientY, from: offset, scale };
        panel.setPointerCapture(event.pointerId);
        panel.dataset.dragging = 'true';
        event.preventDefault();
      });
      panel.addEventListener('pointermove', event => {
        if (drag?.id !== event.pointerId) return;
        place({ x: drag.from.x + (event.clientX - drag.x) / drag.scale, y: drag.from.y + (event.clientY - drag.y) / drag.scale });
      });
      const drop = event => {
        if (drag?.id !== event.pointerId) return;
        if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 4) pressed = event.timeStamp;
        drag = null;
        delete panel.dataset.dragging;
        remember();
      };
      panel.addEventListener('pointerup', drop);
      panel.addEventListener('pointercancel', drop);
      // The studio resizing must not leave the panel outside it.
      new ResizeObserver(() => place()).observe(bodyEl);

      trigger.addEventListener('click', () => {
        if (!panel.hidden) { close(); return; }
        panel.hidden = false;
        trigger.setAttribute('aria-expanded', 'true');
        render();
        place();
        panel.querySelector('[aria-pressed="true"]')?.focus();
      });
      panel.addEventListener('keydown', event => {
        if (event.key === 'Escape') { event.stopPropagation(); close(); }
        if (event.target.matches('input[type="text"]')) event.stopPropagation();
      });
      api.onLayers(render);
      render();
      return { render };
    }
