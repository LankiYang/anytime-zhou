import { characterSource } from './content/characters.js'

// Keep the loader and the queue warm-up on a single manifest. The latter
// only needs the difference between a battle and the already loading lobby.
export const lobbyMaterials = ['metal_plate', 'concrete_floor_worn_02', 'fabric_leather_02']
export const battleMaterials = [
  'asphalt_02',
  'withered_grass',
  'dry_ground_01',
  'rocky_terrain_02',
  'sandstone_blocks_04',
  'cobblestone_square',
  'concrete_wall_004',
  'concrete_slab_wall_02',
  'concrete_floor_worn_02',
  'rock_face_03',
  'sandy_gravel',
  'rusty_painted_metal',
  'green_metal_rust',
  'fabric_leather_02',
  'plywood',
  'metal_plate',
]
export const lobbyModels = [...new Set(characterSource.map(c => c.model)), 'escort-rig', 'wooden_military_crate']
export const battleModels = [
  ...lobbyModels,
  'wooden_crate_01',
  'concrete_road_barrier',
  'namaqualand_rocks_01',
  'island_tree_01',
  'island_tree_02',
  'namaqualand_boulder_04',
  'namaqualand_cliff_01',
  'shrub_02',
  'grass_medium_02',
  'shrub_03',
  'portable_generator',
  'power_box_01',
]
export const firMaps = ['fir_tree_01_twig_diff', 'fir_tree_01_twig_alpha', 'fir_tree_01_bark_diff']
export const mapFiles = [
  ...battleMaterials.filter(name => !lobbyMaterials.includes(name)).flatMap(name => [name + '.jpg', name + '_n.jpg']),
  ...battleModels.filter(name => !lobbyModels.includes(name)).map(name => name + '.glb'),
  ...firMaps.map(name => name + '.jpg'),
  'valley-lod.bin',
  'watershed.jpg',
]
