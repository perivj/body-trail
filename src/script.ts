================================================================================
1. ARCHIVO: src/script.ts (Reemplazar TODO el contenido de src/script.ts)
================================================================================

import './style.css'
import * as THREE from 'three'
import WebGL from 'three/examples/jsm/capabilities/WebGL'
import { GPUComputationRenderer } from 'three/examples/jsm/misc/GPUComputationRenderer'
import { mergeVertices } from 'three/examples/jsm/utils/BufferGeometryUtils'
import Experience, { isDebug } from './utils/Experience'
import assets from './utils/assets'
import customizeMaterial from './utils/customizeMaterial'
import getIndicesForRandomEdges from './scene/utils/getIndicesForRandomEdges'
import lerpDelta from './scene/utils/lerpDelta'
import { addLights } from './scene/lights'
import skinnedMeshVertexShader from './shaders/skinnedMesh/vertex.glsl'
import skinnedMeshFragmentShader from './shaders/skinnedMesh/fragment.glsl'
import historyInitShader from './shaders/history/init.glsl'
import historyRotateShader from './shaders/history/rotate.glsl'

if (WebGL.isWebGL2Available() === false) {
  document.body.appendChild(WebGL.getWebGL2ErrorMessage())
  throw new Error('Your graphics card does not seem to support WebGL 2')
}

// Estado global controlado desde TouchDesigner
const audioState = {
  bass: 0,      // 0 a 1: controla explosion/expansion de cintas y densidad
  mid: 0,       // 0 a 1: controla estiramiento/viento de la estela
  high: 0,      // 0 a 1: controla brillo / metalness / velocidad extra
  speed: 1.0,   // multiplicador base de velocidad de baile
  animIndex: 2, // 0: FastRun, 1: Dancing, 2: NorthernSoulSpinCombo
}

declare global {
  interface Window {
    setAudio: (bass: number, mid?: number, high?: number) => void
    setAnim: (index: number) => void
    setSpeed: (speed: number) => void
  }
}

window.setAudio = (bass = 0, mid = 0, high = 0) => {
  audioState.bass = bass
  audioState.mid = mid
  audioState.high = high
}

window.setSpeed = (speed = 1.0) => {
  audioState.speed = speed
}

const webgl = new Experience({
  renderer: {
    canvas: document.querySelector('canvas.webgl') as HTMLCanvasElement,
    alpha: true,
    premultipliedAlpha: true,
  },
  orbitControls: true,
  stats: isDebug,
  gui: isDebug, // Solo muestra controles si agregas ?debug a la URL
})

// Fondo transparente real para TouchDesigner
webgl.renderer.setClearColor(0x000000, 0)
webgl.scene.background = null

const loadingElement = document.querySelector('.loading') as HTMLDivElement
if (loadingElement) {
  loadingElement.style.visibility = 'visible'
}

const modelKey = assets.queue('./models/carla.glb', (key) => {
  return assets.loaders.gltfLoader.loadAsync(key)
})

assets.loadQueued().then(() => {
  /**
   * Renderer
   */
  webgl.renderer.toneMapping = THREE.ACESFilmicToneMapping
  webgl.renderer.toneMappingExposure = 3.6
  webgl.renderer.setClearColor(0x000000, 0)

  /**
   * Camera
   */
  webgl.camera.fov = 35
  webgl.camera.near = 0.1
  webgl.camera.far = 15
  webgl.camera.updateProjectionMatrix()
  webgl.camera.position.set(-4, 0, 0)
  webgl.orbitControls!.target.y = 1
  webgl.orbitControls!.minDistance = 1
  webgl.orbitControls!.maxDistance = 6
  webgl.orbitControls!.minPolarAngle = 0
  webgl.orbitControls!.maxPolarAngle = Math.PI / 2 + 0.15
  webgl.orbitControls!.enableDamping = true

  addMain()
  addLights()

  /**
   * Toggle animation con barra espaciadora
   */
  window.addEventListener('keyup', (event) => {
    if (event.key === ' ') {
      webgl.isAnimationActive = !webgl.isAnimationActive
    }
  })

  /**
   * Start render loop
   */
  setTimeout(() => {
    if (loadingElement) {
      loadingElement.style.visibility = 'hidden'
    }
    webgl.start()
  }, 500)
})

function addMain() {
  const glbRoot = assets.get<any>(modelKey)
  const vertexStore = prepareSkinnedMeshSampler(glbRoot.scene)

  const positionHistoryPass = createHistoryPass({
    numFrames: 60,
    numVertices: vertexStore.numVertices,
    srcMapWidth: vertexStore.mapWidth,
    srcMapHeight: vertexStore.mapHeight,
    srcMap: vertexStore.positionMap,
  })

  const mixer = new THREE.AnimationMixer(glbRoot.scene)
  mixer.timeScale = 1
  mixer.clipAction(glbRoot.animations[audioState.animIndex]).play()

  // Funcion global para cambiar de paso de baile desde TouchDesigner
  window.setAnim = (index: number) => {
    const safeIndex = Math.max(0, Math.min(glbRoot.animations.length - 1, Math.floor(index)))
    if (audioState.animIndex !== safeIndex) {
      audioState.animIndex = safeIndex
      mixer.stopAllAction()
      mixer.clipAction(glbRoot.animations[safeIndex]).play()
      positionHistoryPass.setNeedsReset()
    }
  }

  const { geometry: ribbonGeometry, setDrawDensity: setRibbonsDensity } =
    createRibbonsGeometry(vertexStore.geometry, positionHistoryPass.numFrames)

  setRibbonsDensity(0.55)

  const uniforms = {
    uPositionHistoryMap: {
      value: null! as THREE.Texture,
    },
    uHistoryMapSize: {
      value: new THREE.Vector2(
        positionHistoryPass.mapWidth,
        positionHistoryPass.mapHeight
      ),
    },
    uAudioExplode: {
      value: 0.0,
    },
  }

  const { material } = customizeMaterial(
    new THREE.MeshStandardMaterial({
      flatShading: true,
      metalness: 0.36,
      roughness: 0.0,
      envMapIntensity: 0.4,
      map: vertexStore.diffuseMap,
      side: THREE.DoubleSide,
    }),
    uniforms,
    customizeRibbonsShader
  )

  const mesh = new THREE.Mesh(ribbonGeometry, material)
  webgl.scene.add(mesh)

  const mouse3D = createMouse3D()
  mouse3D.setPosition(new THREE.Vector3(0, 0, 1))

  webgl.events.tick.on((deltaTime) => {
    mouse3D.update(deltaTime)

    // 1. Velocidad de baile modulada con el audio
    mixer.timeScale = audioState.speed + audioState.bass * 0.65
    mixer.update(deltaTime)
    vertexStore.update()

    // 2. Densidad de cintas reactiva al Bass (entre 0.35 y 1.0)
    const targetDensity = THREE.MathUtils.clamp(0.35 + audioState.bass * 0.65, 0.2, 1.0)
    setRibbonsDensity(targetDensity)

    // 3. Explosion / expansion de vertices en los golpes de sub-grave
    uniforms.uAudioExplode.value = THREE.MathUtils.lerp(
      uniforms.uAudioExplode.value,
      audioState.bass * 0.18,
      0.35
    )

    // 4. Brillo / reflejo reactivo a los agudos (High)
    material.envMapIntensity = 0.4 + audioState.high * 2.5

    // 5. Estiramiento de la estela reactivo a los medios (Mid)
    const shift = positionHistoryPass.uniforms.uShift.value
    shift.copy(mouse3D.position)
    const windMultiplier = 1.0 + audioState.mid * 2.5
    shift.multiplyScalar(-0.05 * deltaTime * 60 * windMultiplier)
    shift.y = 0
    positionHistoryPass.update()

    mesh.position.set(mouse3D.smoothPosition.x, 0, mouse3D.smoothPosition.z)
    mesh.position.multiplyScalar(0.5)

    uniforms.uPositionHistoryMap.value = positionHistoryPass.getCurrentMap()
  })
}

//----------------------------------------------------------
function prepareSkinnedMeshSampler(model: THREE.Group) {
  let skinnedMesh: THREE.SkinnedMesh = null!
  model.traverse((child) => {
    if (child instanceof THREE.SkinnedMesh) {
      skinnedMesh = child
    }
  })

  if (!skinnedMesh) throw new Error('SkinnedMesh not found')

  if (Array.isArray(skinnedMesh.material)) {
    throw new Error('Array material is not supported')
  }

  const diffuseMap: THREE.Texture = (skinnedMesh.material as any).map
  if (!diffuseMap) throw new Error('diffuseMap not found')

  const newGeometry = mergeVertices(skinnedMesh.geometry)
  const vertexStore = createVertexStore(newGeometry)

  const container = new THREE.Group()
  container.scale.multiplyScalar(0.01)
  container.add(model)
  vertexStore.scene.add(container)

  skinnedMesh.geometry.dispose()
  skinnedMesh.geometry = vertexStore.geometry

  skinnedMesh.material.dispose()
  skinnedMesh.material = vertexStore.material

  // @ts-ignore
  skinnedMesh.isMesh = false
  // @ts-ignore
  skinnedMesh.isPoints = true

  return {
    ...vertexStore,
    diffuseMap,
  }
}

function createVertexStore(geometry: THREE.BufferGeometry) {
  const numVertices = geometry.attributes.position.count
  const fragIndices = new Float32Array(numVertices)
  for (let i = 0; i < numVertices; i++) {
    fragIndices[i] = i
  }
  geometry.setAttribute(
    'aFragIndex',
    new THREE.Float32BufferAttribute(fragIndices, 1)
  )

  const mapWidth = 512
  const mapHeight = THREE.MathUtils.ceilPowerOfTwo(
    Math.ceil(numVertices / mapWidth)
  )
  const renderTarget = new THREE.WebGLRenderTarget(mapWidth, mapHeight, {
    depthBuffer: false,
    stencilBuffer: false,
    type: THREE.FloatType,
    format: THREE.RGBAFormat,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    wrapS: THREE.ClampToEdgeWrapping,
    wrapT: THREE.ClampToEdgeWrapping,
  })

  const material = new THREE.ShaderMaterial({
    uniforms: {
      uMapWidth: { value: mapWidth },
      uMapHeight: { value: mapHeight },
    },
    vertexShader: skinnedMeshVertexShader,
    fragmentShader: skinnedMeshFragmentShader,
  })

  const scene = new THREE.Scene()

  return {
    numVertices,
    mapWidth,
    mapHeight,
    geometry,
    material,
    scene,
    positionMap: renderTarget.texture,
    update,
  }

  function update() {
    const { renderer, camera } = webgl
    const originalRenderTarget = renderer.getRenderTarget()
    renderer.setRenderTarget(renderTarget)
    renderer.render(scene, camera)
    renderer.setRenderTarget(originalRenderTarget)
  }
}

//----------------------------------------------------------
type HistoryPassOptions = {
  numFrames: number
  mapWidth?: number
  numVertices: number
  srcMapWidth: number
  srcMapHeight: number
  srcMap: THREE.Texture
}

function createHistoryPass({
  numFrames,
  mapWidth = 1024,
  numVertices,
  srcMapWidth,
  srcMapHeight,
  srcMap,
}: HistoryPassOptions) {
  const numFragments = numVertices * numFrames
  const mapHeight = THREE.MathUtils.ceilPowerOfTwo(
    Math.ceil(numFragments / mapWidth)
  )
  const gpuCompute = new GPUComputationRenderer(
    mapWidth,
    mapHeight,
    webgl.renderer
  )
  if (webgl.renderer.capabilities.isWebGL2 === false) {
    gpuCompute.setDataType(THREE.HalfFloatType)
  }

  const initialHistoryMap = gpuCompute.createTexture()
  const historyVariable = gpuCompute.addVariable(
    'uHistoryMap',
    historyRotateShader,
    initialHistoryMap
  )
  gpuCompute.setVariableDependencies(historyVariable, [historyVariable])

  const uniforms = {
    uMap: { value: srcMap },
    uMapSize: { value: new THREE.Vector2(srcMapWidth, srcMapHeight) },
    uNumFrames: { value: numFrames },
    uShift: { value: new THREE.Vector3() },
  }
  Object.assign(historyVariable.material.uniforms, uniforms)

  const error = gpuCompute.init()
  if (error !== null) {
    console.error(error)
  }

  const initShader = gpuCompute.createShaderMaterial(
    historyInitShader,
    uniforms
  )

  let shouldReset = true

  return {
    numFrames,
    numVertices,
    mapWidth,
    mapHeight,
    uniforms,
    update,
    getCurrentMap,
    setNeedsReset,
  }

  function init() {
    const currentRenderTarget =
      gpuCompute.getCurrentRenderTarget(historyVariable)
    const alternateRenderTarget =
      gpuCompute.getAlternateRenderTarget(historyVariable)
    gpuCompute.doRenderTarget(initShader, currentRenderTarget)
    gpuCompute.doRenderTarget(initShader, alternateRenderTarget)
  }

  function update() {
    if (shouldReset) {
      shouldReset = false
      init()
    }
    gpuCompute.compute()
  }

  function getCurrentMap() {
    return gpuCompute.getCurrentRenderTarget(historyVariable).texture
  }

  function setNeedsReset() {
    shouldReset = true
  }
}

//----------------------------------------------------------
function createRibbonsGeometry(
  srcGeometry: THREE.BufferGeometry,
  numFrames: number
) {
  const srcUvs = srcGeometry.attributes.uv.array as Float32Array
  const edgesIndices = getIndicesForRandomEdges(srcGeometry, 0.35).flat()

  const numEdges = edgesIndices.length / 2
  const numSeguments = numFrames - 1
  const numTriangles = numEdges * 2 * numSeguments
  const numVertices = 3 * numTriangles
  const positions = new Float32Array(numVertices * 3)
  const uvs = new Float32Array(numVertices * 2)
  for (let e = 0; e < numEdges; e++) {
    for (let f = 0; f < numSeguments; f++) {
      const segIndex = e * numSeguments + f

      const vertexIndex0 = edgesIndices[2 * e + 0]
      const vertexIndex1 = edgesIndices[2 * e + 1]

      const i0 = vertexIndex0 * numFrames + f
      const i1 = vertexIndex1 * numFrames + f
      const i2 = i0 + 1
      const i3 = i1 + 1

      const u0 = srcUvs[2 * vertexIndex0 + 0]
      const v0 = srcUvs[2 * vertexIndex0 + 1]
      const u1 = srcUvs[2 * vertexIndex1 + 0]
      const v1 = srcUvs[2 * vertexIndex1 + 1]

      positions[segIndex * 18 + 0] = i0
      positions[segIndex * 18 + 1] = i1
      positions[segIndex * 18 + 2] = i2

      positions[segIndex * 18 + 3] = i1
      positions[segIndex * 18 + 4] = i2
      positions[segIndex * 18 + 5] = i0

      positions[segIndex * 18 + 6] = i2
      positions[segIndex * 18 + 7] = i0
      positions[segIndex * 18 + 8] = i1

      uvs[segIndex * 12 + 0] = u0
      uvs[segIndex * 12 + 1] = v0

      uvs[segIndex * 12 + 2] = u1
      uvs[segIndex * 12 + 3] = v1

      uvs[segIndex * 12 + 4] = u0
      uvs[segIndex * 12 + 5] = v0

      positions[segIndex * 18 + 9] = i1
      positions[segIndex * 18 + 10] = i3
      positions[segIndex * 18 + 11] = i2

      positions[segIndex * 18 + 12] = i3
      positions[segIndex * 18 + 13] = i2
      positions[segIndex * 18 + 14] = i1

      positions[segIndex * 18 + 15] = i2
      positions[segIndex * 18 + 16] = i1
      positions[segIndex * 18 + 17] = i3

      uvs[segIndex * 12 + 6] = u1
      uvs[segIndex * 12 + 7] = v1

      uvs[segIndex * 12 + 8] = u1
      uvs[segIndex * 12 + 9] = v1

      uvs[segIndex * 12 + 10] = u0
      uvs[segIndex * 12 + 11] = v0
    }
  }

  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3))
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2))

  let drawDensity = 1

  return {
    geometry,
    setDrawDensity,
  }

  function setDrawDensity(value: number) {
    if (Math.abs(drawDensity - value) > 0.005) {
      drawDensity = value
      const numStrokes = Math.floor(numEdges * value)
      geometry.setDrawRange(0, numStrokes * numSeguments * 6)
    }
  }
}

function customizeRibbonsShader(shader: THREE.Shader) {
  shader.vertexShader = shader.vertexShader.replace(
    '#include <common>',
    /* glsl */ `
      #include <common>

      uniform sampler2D uPositionHistoryMap;
      uniform vec2 uHistoryMapSize;
      uniform float uAudioExplode;

      vec2 texCoordAt(int index, in vec2 size) {
        return vec2(
          float(index % int(size.x)) / size.x,
          float(index / int(size.x)) / size.y
        );
      }
    `
  )
  shader.vertexShader = shader.vertexShader.replace(
    '#include <uv_vertex>',
    /* glsl */ `
      #include <uv_vertex>

      vec3 worldPos0 = texture2D(
        uPositionHistoryMap,
        texCoordAt(int(position.x), uHistoryMapSize)
      ).xyz;
    `
  )
  shader.vertexShader = shader.vertexShader.replace(
    '#include <beginnormal_vertex>',
    /* glsl */ `
      #include <beginnormal_vertex>

      vec3 worldPos1 = texture2D(
        uPositionHistoryMap,
        texCoordAt(int(position.y), uHistoryMapSize)
      ).xyz;
      vec3 worldPos2 = texture2D(
        uPositionHistoryMap,
        texCoordAt(int(position.z), uHistoryMapSize)
      ).xyz;
      objectNormal = normalize(cross(worldPos1 - worldPos0, worldPos2 - worldPos0));
    `
  )
  shader.vertexShader = shader.vertexShader.replace(
    '#include <begin_vertex>',
    /* glsl */ `
      #include <begin_vertex>

      // Expansion reactiva al audio sobre la normal de la cinta
      transformed = worldPos0 + objectNormal * uAudioExplode;
    `
  )
}

//----------------------------------------------------------
function createMouse3D(lerpFactor = 0.1) {
  const { camera, pointer, events } = webgl
  const position = new THREE.Vector3(0, 0, 0.8)
  const smoothPosition = position.clone()
  const raycaster = new THREE.Raycaster()
  const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0))
  const intersectPoint = new THREE.Vector3()

  let pointerMoved = false
  events.pointermove.once(() => {
    pointerMoved = true
  })

  return {
    position,
    smoothPosition,
    update,
    setPosition,
  }

  function update(deltaTime: number) {
    if (!pointerMoved) return

    camera.updateMatrixWorld()
    raycaster.setFromCamera(pointer, camera)
    plane.normal.copy(camera.position).normalize()
    if (raycaster.ray.intersectPlane(plane, intersectPoint)) {
      position.copy(intersectPoint)
    }

    smoothPosition.lerp(position, lerpDelta(lerpFactor, deltaTime))
  }

  function setPosition(newPosition: THREE.Vector3) {
    position.copy(newPosition)
    smoothPosition.copy(newPosition)
  }
}


================================================================================
2. ARCHIVO: src/index.html (Dejar limpio sin creditos ni carteles)
================================================================================

<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Body Trail</title>
  </head>
  <body>
    <canvas class="webgl"></canvas>
    <div class="loading"></div>
  </body>
</html>


================================================================================
3. ARCHIVO: src/style.css (Asegurar fondo transparente)
================================================================================

* {
  margin: 0;
  padding: 0;
}

html,
body {
  overflow: hidden;
  background: transparent !important;
}

.webgl {
  position: fixed;
  top: 0;
  left: 0;
  outline: none;
  background: transparent !important;
}


================================================================================
4. TOUCHDESIGNER: Codigo Python para el CHOP Execute DAT (Value Change: On)
================================================================================

def onValueChange(channel, sampleIndex, val, prev):
	chop = channel.owner
	bass = chop['bass'] if chop['bass'] else 0.0
	mid  = chop['mid']  if chop['mid']  else 0.0
	high = chop['high'] if chop['high'] else 0.0
	
	wb = op('Body_Trail')
	if wb:
		wb.par.Javascript = f"if(window.setAudio) window.setAudio({bass:.3f}, {mid:.3f}, {high:.3f});"
		wb.par.Sendjavascript.pulse()
	return
