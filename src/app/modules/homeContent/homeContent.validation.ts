import { z } from 'zod'
import { HOME_ICONS } from './homeContent.model'

/** A site path ("/live") or an http(s) URL. Nothing else, so no javascript: links. */
const link = z
  .string()
  .trim()
  .max(300)
  .refine((v) => v === '' || /^\/(?!\/)/.test(v) || /^https?:\/\//i.test(v), 'Use a path like /marketplace or a full https:// link.')

const imageUrl = z
  .string()
  .trim()
  .max(1000)
  .refine((v) => v === '' || /^https?:\/\//i.test(v) || /^\/(?!\/)/.test(v), 'Image must be an uploaded image URL.')
  .optional()

const icon = z.enum(HOME_ICONS)

const save = z.object({
  body: z.object({
    hero: z.object({
      titleLine1: z.string().trim().max(40),
      titleLine2: z.string().trim().max(40),
      subtitle: z.string().trim().max(160),
      ctaLabel: z.string().trim().min(1, 'Button text is required.').max(40),
      ctaLink: link.refine((v) => v !== '', 'Button link is required.'),
      imageUrl,
    }),
    tiles: z
      .array(
        z.object({
          label: z.string().trim().min(1, 'Every tile needs a name.').max(30),
          icon,
          imageUrl,
          categoryId: z.string().trim().max(40).optional(),
          link: link.optional(),
          enabled: z.boolean(),
        }),
      )
      .max(12, 'At most 12 tiles.'),
    trust: z
      .array(z.object({ icon, text: z.string().trim().min(1, 'Badge text is required.').max(40) }))
      .max(4, 'At most 4 badges.'),
  }),
})

export const HomeContentValidations = { save }
