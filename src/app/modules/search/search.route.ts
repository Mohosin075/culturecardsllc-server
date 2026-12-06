import express from 'express'
import { optionalAuth } from '../../middleware/auth'
import { SearchController } from './search.controller'

const router = express.Router()

// GET /search?q=&type=top|products|shows|sellers|categories&page=&limit=
//   &category=<id>&minPrice=&maxPrice=&sellerId=&sort=&showStatus=live|upcoming|all&log=1
router.get('/', optionalAuth, SearchController.search)
router.get('/trending', SearchController.trending)

export const SearchRoutes = router
