/*
|--------------------------------------------------------------------------
| Routes file
|--------------------------------------------------------------------------
|
| The routes file is used for defining the HTTP routes.
|
*/

import ReplaysController from '#controllers/replays_controller'
import router from '@adonisjs/core/services/router'
router.get('/', [ReplaysController, 'home'])
router.get('/replays', [ReplaysController, 'index'])
router.get('/stats', [ReplaysController, 'stats'])
router.get('/faker', [ReplaysController, 'faker'])
