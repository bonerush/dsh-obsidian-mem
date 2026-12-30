// @ts-check
import { blood } from './blood.js'

/** Keep only handbook prose shared by both brief modes. */
export const stripFenceAndComments = (text) => blood('handbook', String(text))

/** Collect headings and complete navigation targets from the project hub. */
export const outlineUnits = (body) => blood('outline', String(body))

/** Preserve preference groups with at least one visible item. */
export const preferenceUnits = (body) => blood('preferences', String(body))

/** Ignore incomplete links in user-authored lists. */
export const hasBalancedLinks = (text) => blood('links', text)
