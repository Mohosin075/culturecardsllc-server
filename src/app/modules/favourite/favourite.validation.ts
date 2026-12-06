import { z } from 'zod'
import { FavouriteType } from './favourite.interface'

const toggleFavouriteZodSchema = z.object({
  body: z
    .object({
      favouriteType: z.enum(
        Object.values(FavouriteType) as [string, ...string[]],
      ),
      service: z.string().optional(),
      provider: z.string().optional(),
      product: z.string().optional(),
    })
    .refine(
      data => {
        if (data.favouriteType === FavouriteType.SERVICE && !data.service)
          return false
        if (data.favouriteType === FavouriteType.PROVIDER && !data.provider)
          return false
        if (data.favouriteType === FavouriteType.PRODUCT && !data.product)
          return false
        return true
      },
      {
        message:
          'A service, provider or product ID must be provided to match favouriteType',
      },
    ),
})

export const FavouriteValidation = {
  toggleFavouriteZodSchema,
}
