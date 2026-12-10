import { expect, test } from '@playwright/test'
import { type ArtifactApp, launchArtifactApp } from './helpers/artifact-app'

const PAGE = (heading: string) => `<!doctype html><html><body><h1>${heading}</h1></body></html>`

/**
 * End-to-end verification of nested folders and colored tags in the Drive-style Artifacts center, including agent
 * tool creation/organization, recursive tag filtering, tag editing, and safe folder subtree deletion.
 */
test('organizes artifacts with nested folders and colored tags via UI and agent tools', async () => {
  test.setTimeout(240_000)
  let owner: ArtifactApp | undefined
  try {
    owner = await launchArtifactApp({
      name: 'artifacts-organization',
      respond: (request) => {
        if ('create-1' in request.toolResults) return { text: 'Published.' }
        if (request.lastUser.includes('PUBLISH_ORGANIZED')) {
          return {
            call: {
              id: 'create-1',
              name: 'artifact_create',
              args: {
                title: 'MRR Q4',
                files: [{ path: 'index.html', content: PAGE('MRR Q4') }],
                folderPath: 'Clients/Acme',
                tags: ['dashboard', 'q4'],
              },
            },
          }
        }
        return { text: 'Done.' }
      },
    })
    const { page } = owner

    // 1. Agent publishes directly into nested folder Clients/Acme with tags dashboard and q4.
    await owner.send('PUBLISH_ORGANIZED: create MRR report', 'Published.')
    const published = owner.toolResult('create-1')
    expect(published).toMatchObject({
      ok: true,
      artifact: { title: 'MRR Q4', folder: { path: 'Clients/Acme' }, tags: ['dashboard', 'q4'] },
    })

    // Seed a second artifact at root directly via the host admin so root has both a folder and an unfiled artifact.
    const admin = owner.gateway.artifactAdmin!
    const rootArtifact = await admin.create({
      title: 'Root Notes',
      owner: { kind: 'device', id: 'device-1' },
      origin: { workspaceId: null, conversationId: null, conversationTitle: null },
      files: [{ path: 'index.html', bytes: new TextEncoder().encode(PAGE('Root Notes')) }],
    })

    // Open the Artifacts center.
    await page.getByTestId('sidebar-artifacts').click()
    const center = page.getByTestId('artifacts-center')
    await expect(center).toBeVisible()

    // 2. Drive-style root shows top-level folder "Clients" and only root artifact "Root Notes" (not nested MRR Q4).
    const folderCards = center.getByTestId('artifact-folder-card')
    await expect(folderCards).toHaveCount(1)
    await expect(folderCards.first()).toContainText('Clients')
    await expect(center.getByTestId('artifact-card')).toHaveCount(1)
    await expect(center.getByTestId('artifact-card').first()).toContainText('Root Notes')

    // 3. Navigate into Clients -> Acme via folder cards and verify MRR Q4 + colored tags inside Acme.
    await folderCards.first().getByTestId('artifact-folder-open').click()
    await expect(center.getByTestId('artifact-breadcrumbs')).toContainText('Clients')
    await expect(center.getByTestId('artifact-folder-card')).toHaveCount(1)
    await expect(center.getByTestId('artifact-folder-card').first()).toContainText('Acme')

    await center.getByTestId('artifact-folder-card').first().getByTestId('artifact-folder-open').click()
    await expect(center.getByTestId('artifact-breadcrumbs')).toContainText('Acme')
    await expect(center.getByTestId('artifact-card')).toHaveCount(1)
    await expect(center.getByTestId('artifact-card').first()).toContainText('MRR Q4')
    await expect(center.getByTestId('artifact-card').first()).toContainText('dashboard')

    // Create a subfolder "Proposals" inside Acme from the breadcrumb action button.
    await center.getByTestId('artifact-new-folder').click()
    await page.getByTestId('artifact-folder-name-input').fill('Proposals')
    await page.getByTestId('artifact-folder-submit').click()
    await expect(center.getByTestId('artifact-folder-card')).toHaveCount(1)
    await expect(center.getByTestId('artifact-folder-card').first()).toContainText('Proposals')

    // 4. Return to root via breadcrumb and filter by tag "dashboard" -> recursive search surfaces MRR Q4 with folder path.
    await center.getByTestId('artifact-breadcrumb-root').click()
    await expect(center.getByTestId('artifact-card')).toHaveCount(1)
    await expect(center.getByTestId('artifact-card').first()).toContainText('Root Notes')

    await center.getByTestId('artifact-tag-filter').click()
    await page.getByTestId('artifact-tag-option-dashboard').locator('button').first().click()
    await page.keyboard.press('Escape')

    await expect(center.getByTestId('artifacts-active-tags')).toContainText('dashboard')
    await expect(center.getByTestId('artifact-card')).toHaveCount(1)
    await expect(center.getByTestId('artifact-card').first()).toContainText('MRR Q4')
    await expect(center.getByTestId('artifact-card').first().getByTestId('artifact-card-folder')).toContainText(
      'Clients/Acme'
    )

    // 5. Rename & recolor tag "dashboard" -> "KPI" (emerald) globally in the popover.
    await center.getByTestId('artifact-tag-filter').click()
    await page.getByTestId('artifact-tag-edit-dashboard').click()
    await page.getByTestId('artifact-tag-edit-input').fill('KPI')
    await page.getByTestId('artifact-tag-edit-color-emerald').click()
    await page.getByTestId('artifact-tag-edit-save').click()
    await page.keyboard.press('Escape')

    await expect(center.getByTestId('artifacts-active-tags')).toContainText('KPI')
    await expect(center.getByTestId('artifact-card').first()).toContainText('KPI')

    // Clear tag filter and verify root view returns.
    await center.getByTestId('artifacts-clear-tag-filters').click()
    await expect(center.getByTestId('artifact-folder-card')).toHaveCount(1)

    // 6. Move "Root Notes" into Clients/Acme via card menu -> MoveToFolderDialog.
    const rootCard = center.locator(`[data-artifact-id="${rootArtifact.id}"]`)
    await rootCard.getByTestId('artifact-menu').click()
    await page.getByTestId('artifact-menu-move').click()
    const acmeFolder = (await admin.listFolders()).find((f) => f.path === 'Clients/Acme')!
    await page.getByTestId(`artifact-move-option-${acmeFolder.id}`).click()
    await page.getByTestId('artifact-move-confirm').click()

    // Root now has 0 unfiled artifacts and 1 folder ("Clients").
    await expect(center.getByTestId('artifact-card')).toHaveCount(0)
    await expect(center.getByTestId('artifact-folder-card')).toHaveCount(1)

    // 7. Delete folder "Clients" (with Acme + Proposals + 2 artifacts inside) -> artifacts return safely to root!
    await center.getByTestId('artifact-folder-card').first().getByTestId('artifact-folder-menu').click()
    await page.getByTestId('artifact-folder-delete').click()
    const confirmDialog = page.getByRole('dialog')
    await expect(confirmDialog).toContainText('No artifacts will be deleted')
    await expect(confirmDialog).toContainText('2 nested subfolders')
    await confirmDialog.getByRole('button', { name: 'Delete folder' }).click()

    await expect(center.getByTestId('artifact-folder-card')).toHaveCount(0)
    await expect(center.getByTestId('artifact-card')).toHaveCount(2)
    await expect(center).toContainText('MRR Q4')
    await expect(center).toContainText('Root Notes')
  } finally {
    await owner?.close()
  }
})
