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

const audioState = {
  speed: 0.0,
  prevSpeed: 0.0,
  punch: 0.0,
  animIndex: 2,
}

declare global {
  interface Window {
    setSpeed: (speed: number) => void
    setAnim: (index: number) => void
  }
}

window.setSpeed = (speed = 0) => {
  const clamped = THREE.MathUtils.clamp(speed, 0.0, 2.5)
  const rise = Math.max(0, clamped - audioState.prevSpeed)
  audioState.punch = Math.min(2.0, audioState.punch + rise * 4.5)
  audioState.prevSpeed = clamped
  audioState.speed = clamped
}

const webgl = new Experience({
  renderer: {
    canvas: document.querySelector('canvas.webgl') as HTMLCanvasElement,
    alpha: true,
    premultipliedAlpha: true,
  },
  orbitControls: true,
  stats: isDebug,
  gui: isDebug,
})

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
  webgl.renderer.toneMapping = THREE.ACESFilmicToneMapping
  webgl.renderer.toneMappingExposure = 3.6
  webgl.renderer.setClearColor(0x000000, 0)

  webgl.camera.fov = 35
  webgl.camera.near = 0.1
  webgl.camera.far = 20
  webgl.camera.updateProjectionMatrix()
  webgl.camera.position.set(-4, 0.8, 0)
  webgl.orbitControls!.target.y = 1
  webgl.orbitControls!.minDistance = 0.5
  webgl.orbitControls!.maxDistance = 12
  webgl.orbitControls!.minPolarAngle = 0
  webgl.orbitControls!.maxPolarAngle = Math.PI / 2 + 0.15
  webgl.orbitControls!.enableDamping = true
  webgl.orbitControls!.enableZoom = true
  webgl.orbitControls!.enableRotate = true
  webgl.orbitControls!.enablePan = true
  webgl.orbitControls!.autoRotate = true
  webgl.orbitControls!.autoRotateSpeed = 0.5

  // Respaldo directo de zoom con rueda del mouse para TouchDesigner Web Render
  const canvasEl = webgl.renderer.domElement
  canvasEl.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault()
      const controls = webgl.orbitControls
      if (!controls) return
      const offset = webgl.camera.position.clone().sub(controls.target)
      const zoomFactor = e.deltaY > 0 ? 1.08 : 0.92
      const newDist = THREE.MathUtils.clamp(
        offset.length() * zoomFactor,
        controls.minDistance,
        controls.maxDistance
      )
      offset.setLength(newDist)
      webgl.camera.position.copy(controls.target).add(offset)
      controls.update()
    },
    { passive: false }
  )

  addMain()
  addLights()

  window.addEventListener('keyup', (event) => {
    if (event.key === ' ') {
      webgl.isAnimationActive = !webgl.isAnimationActive
    }
  })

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

  setRibbonsDensity(0.85)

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
    uNumFrames: {
      value: positionHistoryPass.numFrames,
    },
    uTrailLength: {
      value: 0.03,
    },
  }

  const { material } = customizeMaterial(
    new THREE.MeshStandardMaterial({
      flatShading: true,
      metalness: 0.36,
      roughness: 0.0,
      envMapIntensity: 0.4,
      map: vertexStore.diffuseMap,
      transparent: true,
      side: THREE.DoubleSide,
    }),
    uniforms,
    customizeRibbonsShader
  )

  const mesh = new THREE.Mesh(ribbonGeometry, material)
  webgl.scene.add(mesh)

  const mouse3D = createMouse3D()
  mouse3D.setPosition(new THREE.Vector3(0, 0, 1))

  let smoothSpeed = 0.0
  let smoothTrailLength = 0.03
  const forwardDir = new THREE.Vector3()
  const tangentDir = new THREE.Vector3()

  webgl.events.tick.on((deltaTime) => {
    mouse3D.update(deltaTime)

    const safeDelta = Math.min(deltaTime, 0.05)

    const curvedInput = Math.pow(audioState.speed, 1.5)
    smoothSpeed = THREE.MathUtils.lerp(smoothSpeed, curvedInput, 0.2)
    audioState.punch = THREE.MathUtils.lerp(audioState.punch, 0.0, 0.14)

    const totalEnergy = THREE.MathUtils.clamp(smoothSpeed + audioState.punch * 0.85, 0.0, 2.5)

    // 1. Velocidad de baile
    mixer.timeScale = 0.08 + totalEnergy * 0.9
    mixer.update(safeDelta)
    vertexStore.update()

    // 2. Giro de camara mediante OrbitControls
    if (webgl.orbitControls) {
      webgl.orbitControls.autoRotateSpeed = 0.2 + totalEnergy * 6.5
    }

    // 3. Longitud de estela
    const targetTrail = THREE.MathUtils.clamp(0.03 + totalEnergy * 0.97, 0.03, 1.0)
    const fadeRate = targetTrail > smoothTrailLength ? 0.35 : 0.12
    smoothTrailLength = THREE.MathUtils.lerp(smoothTrailLength, targetTrail, fadeRate)
    uniforms.uTrailLength.value = smoothTrailLength

    // 4. Arrastre perpendicular a la vista de la camara
    webgl.camera.getWorldDirection(forwardDir)
    forwardDir.y = 0
    if (forwardDir.lengthSq() < 0.0001) forwardDir.set(0, 0, 1)
    forwardDir.normalize()
    tangentDir.set(-forwardDir.z, 0, forwardDir.x)

    const shift = positionHistoryPass.uniforms.uShift.value
    shift.copy(tangentDir)
    shift.multiplyScalar(0.05 * safeDelta * 60 * totalEnergy)
    positionHistoryPass.update()

    uniforms.uPositionHistoryMap.value = positionHistoryPass.getCurrentMap()
  })
}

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
      uniform float uNumFrames;
      uniform float uTrailLength;

      varying float vTrailAlpha;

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

      float f0 = mod(position.x, uNumFrames);
      float f1 = mod(position.y, uNumFrames);
      float f2 = mod(position.z, uNumFrames);
      float maxFrame = max(f0, max(f1, f2));
      float frameAge = maxFrame / max(uNumFrames - 1.0, 1.0);

      float bodyMask = 1.0 - smoothstep(0.0, 0.04, frameAge);
      float trailMask = 1.0 - smoothstep(max(0.0, uTrailLength - 0.1), uTrailLength + 0.02, frameAge);
      vTrailAlpha = max(bodyMask, trailMask);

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

      transformed = worldPos0;
    `
  )

  shader.fragmentShader = shader.fragmentShader.replace(
    '#include <common>',
    /* glsl */ `
      #include <common>
      varying float vTrailAlpha;
    `
  )
  shader.fragmentShader = shader.fragmentShader.replace(
    '#include <dithering_fragment>',
    /* glsl */ `
      #include <dithering_fragment>
      gl_FragColor.a *= vTrailAlpha;
      if (gl_FragColor.a < 0.05) discard;
    `
  )
}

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
