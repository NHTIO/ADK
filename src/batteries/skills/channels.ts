import { v6 as uuidv6 } from 'uuid'
import { Retrievable, SpooledMarkdownArtifact, autoSpoolRetrievable } from '@nhtio/adk/common'

import type { SkillDescriptor } from './types'
import type { SkillLoadChannel, SkillRef } from './contracts'
import type { DispatchContext, TurnContext } from '@nhtio/adk/types'

/**
 * Resolve the per-skill projection channel.
 * @param descriptor - Skill descriptor whose explicit channel takes precedence.
 * @param defaultChannel - Manager-level channel used when the descriptor omits one.
 * @returns Descriptor channel, manager default, or `handle` in that order.
 */
export const resolveSkillChannel = (
  descriptor: SkillDescriptor,
  defaultChannel: SkillLoadChannel | undefined
): SkillLoadChannel => descriptor.channel ?? defaultChannel ?? 'handle'

/**
 * Spool a skill body exactly once for a loaded record.
 * @param ctx - Turn or dispatch context that owns retrievable storage.
 * @param ref - Source-qualified reference identifying the loaded skill.
 * @param descriptor - Skill metadata supplying trust provenance.
 * @param body - Skill instructions to expose through the selected channel.
 * @param channel - Selects inline content or handle-based projection.
 * @returns Stored retrievable representing the skill body.
 */
export const spoolSkillBody = async (
  ctx: DispatchContext | TurnContext,
  ref: SkillRef,
  descriptor: SkillDescriptor,
  body: string,
  channel: SkillLoadChannel
): Promise<Retrievable> => {
  const now = new Date().toISOString()
  return autoSpoolRetrievable(
    ctx,
    new Retrievable({
      id: uuidv6(),
      content: body,
      artifactConstructor: () => SpooledMarkdownArtifact,
      trustTier: descriptor.trustTier ?? 'third-party-public',
      inline: channel === 'inline',
      source: `${ref.sourceId}:${ref.id}`,
      kind: 'skill',
      createdAt: now,
      updatedAt: now,
    })
  )
}
