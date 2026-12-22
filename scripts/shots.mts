import { bySel, chatNode, clickControl, completeSession, fixtureText, pointerAway, type Pilot } from '@miorin/dsh-plugin-shots'

const stage = bySel('[data-distill-stage]')

export default {
  locales: ['zh', 'en'],
  scenes: [{
    id: 'main',
    async capture(page, { locale }) {
      // The runner doubles pixels for desktop frames, so a compact window at 1x stays crisp.
      await page.session.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false })
      const { reply } = fixtureText(locale)
      if (!await page.eval(`Boolean(${stage})`)) {
        await completeSession(page, undefined, locale)
        await page.hover(chatNode(reply))
        await clickControl(page, bySel('.dsh-session-distill-btn'), 'Distill this conversation')
      }
      await pointerAway(page)
      const witness = await page.waitFor(`(() => {
        const root = ${stage}
        const create = root?.querySelector('[data-distill-confirm]')
        const preview = root?.querySelector('[data-distill-preview]')
        const box = root?.getBoundingClientRect()
        if (!box || box.right > innerWidth || box.bottom > innerHeight || root.getAnimations().some(animation => animation.playState === 'running')) return false
        if (!create || create.disabled || !preview?.innerText.includes(${JSON.stringify(reply)}) || root.querySelector('.dsh-distill-updating')) return false
        return { title: root.querySelector('.dsh-distill-title-input')?.value, create: create.innerText.trim() }
      })()`, 30_000)
      return { finder: stage, padding: 0, witness }
    },
  }],
} satisfies Pilot
