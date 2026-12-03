import { IPaginationOptions } from '../interfaces/pagination'
import { MAX_STAFF_LIMIT } from '../app/middleware/querySafety'

const calculatePagination = (options: IPaginationOptions) => {
  // Whole numbers ≥ 1; the request guard (querySafety) applies the real caps,
  // this only stops NaN or a negative skip if a caller passes odd values.
  const page = Math.max(1, Math.floor(Number(options.page)) || 1)
  const limit = Math.min(MAX_STAFF_LIMIT, Math.max(1, Math.floor(Number(options.limit)) || 10))

  const skip = (page - 1) * limit

  const sortBy = options.sortBy || 'createdAt'
  const sortOrder = options.sortOrder || 'desc'

  return {
    page,
    limit,
    skip,
    sortBy,
    sortOrder,
  }
}

export const paginationHelper = {
  calculatePagination,
}
