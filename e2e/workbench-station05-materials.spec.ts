import { expect, test } from '@playwright/test'

const workbenchUrl = process.env.UNILAB_STATION05_WORKBENCH_URL

test('05 站物料画布原生切换 3D 并驱动机械臂关节', async ({ page }) => {
  test.skip(!workbenchUrl, '需运行连接 05 站工作区和仿真 API 的 Workbench')
  test.setTimeout(120_000)
  await page.goto(workbenchUrl!, { waitUntil: 'domcontentloaded' })
  const materials = page.locator('[id="shell-tab-unilab:material-navigation"]')
  const restricted = page.getByRole('button', { name: /否，我不信任/ })
  await materials.or(restricted).first().waitFor()
  if (await restricted.isVisible()) await restricted.click()
  await materials.click()
  const modes = page.getByRole('group', { name: '实验室视图' })
  await modes.getByRole('button', { name: '3D', exact: true }).click()
  const scene = page.getByLabel('工站三维场景', { exact: true })
  await expect(scene.locator('canvas')).toBeVisible({ timeout: 60_000 })
  await expect(scene).toHaveAttribute('data-applied-joints', /cr5_joint_6/, { timeout: 60_000 })
  await expect(page.locator('.unilab-workbench-material-scene iframe')).toHaveCount(0)

  await page.getByLabel('机械臂模式', { exact: true }).selectOption('preview')
  const points = page.getByLabel('示教点', { exact: true })
  await points.selectOption('0')
  const firstPoint = await points.locator('option:checked').innerText()
  await expect(page.locator('.station05-canvas-readout b')).toHaveText(firstPoint)
  const before = await scene.getAttribute('data-applied-joints')
  await points.selectOption('1')
  await expect.poll(() => scene.getAttribute('data-applied-joints')).not.toBe(before)
  await modes.getByRole('button', { name: '2D', exact: true }).click()
  await expect(scene).toHaveCount(0)
  await expect(modes.getByRole('button', { name: '2D', exact: true })).toHaveAttribute('aria-pressed', 'true')
})
