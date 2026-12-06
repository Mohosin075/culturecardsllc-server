import { Schema, model } from 'mongoose'

/**
 * One row per search term per day, counting how often people searched it.
 * Feeds "Trending searches" on the app's search page. Only searches that
 * found something are counted, so typos do not trend.
 */
export interface ISearchLog {
  term: string
  day: string // YYYY-MM-DD (UTC)
  count: number
}

const SearchLogSchema = new Schema<ISearchLog>(
  {
    term: { type: String, required: true, trim: true, maxlength: 60 },
    day: { type: String, required: true },
    count: { type: Number, default: 0 },
  },
  { timestamps: true, versionKey: false },
)

SearchLogSchema.index({ term: 1, day: 1 }, { unique: true })
SearchLogSchema.index({ day: 1, count: -1 })

export const SearchLog = model<ISearchLog>('SearchLog', SearchLogSchema)
