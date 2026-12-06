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
      const EYE = 'width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"';
      const EYE_OPEN = `<svg ${EYE}><path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z"/><circle cx="8" cy="8" r="2"/></svg>`;
      const EYE_SHUT = `<svg ${EYE}><path d="M2 6.5s2.2 3 6 3 6-3 6-3M4 8.6 3 10.2M8 9.5v1.8M12 8.6l1 1.6"/></svg>`;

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
        const legacy = ['km', 'normal'];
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

        function button(text, description, key, handler, disabled = false) {
          const node = doc.createElement('button');
          node.type = 'button';
          node.textContent = text;
          node.title = description;
          node.setAttribute('aria-label', description);
          node.dataset.layerControl = key;
          node.disabled = disabled;
          node.addEventListener('click', handler);
          return node;
        }

        const modes = mixModes(word);
        const heading = doc.createElement('header');
        const caption = doc.createElement('strong');
        caption.textContent = label;
        heading.append(caption, button('+', word('Add layer', '添加图层'), 'add', () => edit('add'),
          state.items.length >= state.limit));
        heading.append(button('×', word('Close layers', '关闭图层'), 'close', close));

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
          const indicator = doc.createElement('small');
          indicator.textContent = [modes.badge(layer.mix), layer.locked ? '🔒' : ''].filter(Boolean).join(' ');
          indicator.title = modes.label(layer.mix);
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
            row.append(field, visibility);
          } else row.append(select, visibility);
          list.appendChild(row);
        }

        const layer = state.items.find(item => item.id === state.active);
        const { id } = layer;
        const index = state.items.indexOf(layer);
        // Like Photoshop and Procreate: the active layer's mode and opacity sit above the list.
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
          button('↑', word('Move layer up', '上移图层'), 'up', () => edit('move', id, index + 1), index === rows.length - 1),
          button('↓', word('Move layer down', '下移图层'), 'down', () => edit('move', id, index - 1), index === 0),
          button(word('Copy', '复制'), word('Duplicate layer', '复制图层'), 'copy', () => edit('duplicate', id), rows.length >= state.limit),
          button(layer.locked ? word('Unlock', '解锁') : word('Lock', '锁定'),
            layer.locked ? word('Unlock layer', '解锁图层') : word('Lock layer', '锁定图层'),
            'lock', () => edit('locked', id)),
          button(word('Delete', '删除'), word('Delete layer', '删除图层'), 'delete',
            () => edit('delete', id), rows.length === 1 || layer.locked)
        );
        const files = doc.createElement('div');
        files.className = 'cfs-layer-actions';
        const picker = doc.createElement('input');
        picker.type = 'file';
        picker.accept = '.cfs,application/json';
        picker.hidden = true;
        picker.addEventListener('change', async () => {
          if (!picker.files[0]) return;
          try {
            const imported = await api.importProject(JSON.parse(await picker.files[0].text()));
            if (imported) {
              controller.agentDirty = false;
              schedulePush(controller, 0);
            } else panelNotice(bodyEl, word('Finish the current stroke before opening a project.', '请先结束当前笔触，再打开项目。'));
          } catch (error) {
            console.warn('[mpx] project import failed', error);
            panelNotice(bodyEl, word('Could not open this layer project.', '无法打开此图层项目。'));
          }
        });
        files.append(
          button(word('Save project', '保存项目'), word('Save as an editable .cfs file, layers kept', '保存为可编辑的 .cfs 格式（保留图层）'),
            'export', () => {
              const project = api.project();
              if (!project) return;
              const url = URL.createObjectURL(new Blob([JSON.stringify(project)], { type: 'application/json' }));
              const link = doc.createElement('a');
              link.href = url;
              link.download = 'chubby-fish-' + Date.now() + '.cfs';
              link.click();
              window.setTimeout(() => URL.revokeObjectURL(url), 5000);
            }),
          button(word('Open project', '打开项目'), word('Open an editable .cfs file', '打开可编辑的 .cfs 文件'),
            'import', () => picker.click()),
          picker,
        );
        files.classList.add('cfs-layer-files');
        panel.replaceChildren(heading, controls, list, actions, files);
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

      trigger.addEventListener('click', () => {
        if (!panel.hidden) { close(); return; }
        panel.hidden = false;
        trigger.setAttribute('aria-expanded', 'true');
        render();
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
