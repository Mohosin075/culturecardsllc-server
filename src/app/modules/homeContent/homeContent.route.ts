import express from 'express'
import auth from '../../middleware/auth'
import validateRequest from '../../middleware/validateRequest'
import { USER_ROLES } from '../../../enum/user'
import { HomeContentController } from './homeContent.controller'
import { HomeContentValidations } from './homeContent.validation'

const router = express.Router()

router.get('/', HomeContentController.get)
router.put(
  '/',
  auth(USER_ROLES.ADMIN, USER_ROLES.SUPER_ADMIN),
  validateRequest(HomeContentValidations.save),
  HomeContentController.save,
)
router.delete('/', auth(USER_ROLES.ADMIN, USER_ROLES.SUPER_ADMIN), HomeContentController.reset)

export const HomeContentRoutes = router
