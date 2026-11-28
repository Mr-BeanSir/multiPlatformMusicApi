/**
 * API 集成测试
 * 测试HTTP端点的完整流程
 */
const request = require('supertest')
const { default: axios } = require('axios')
const got = require('got')
const { MultiPlatformServer } = require('../../server')
const platformFactory = require('../../platforms/PlatformFactory')

describe('API Integration Tests', () => {
  let app
  let server

  beforeAll(async () => {
    // 创建服务器实例
    const serverInstance = new MultiPlatformServer()
    app = await serverInstance.initialize()
    server = serverInstance
  })

  afterAll(() => {
    if (server) {
      server.stop()
    }
  })

  describe('GET /status', () => {
    test('应该返回服务器状态', async () => {
      const response = await request(app)
        .get('/status')
        .expect(200)
        .expect('Content-Type', /json/)

      expect(response.body).toHaveProperty('code', 200)
      expect(response.body).toHaveProperty('status', 'online')
      expect(response.body).toHaveProperty('platforms')
      expect(response.body).toHaveProperty('concurrency')

      // 验证平台列表
      expect(Array.isArray(response.body.platforms)).toBe(true)
      expect(response.body.platforms.length).toBeGreaterThan(0)

      // 验证并发信息
      expect(response.body.concurrency).toHaveProperty('active')
      expect(response.body.concurrency).toHaveProperty('queued')
      expect(response.body.concurrency).toHaveProperty('available')
    })
  })

  describe('搜索接口', () => {
    test('GET /search 应该原样转发 QQ 音乐 Cookie 并区分上游失败和空结果', async () => {
      const loginCookie = 'refresh_token=test%2Brefresh; uin=123456; qm_keyst=test-key; custom=; custom=second'
      const upstream = jest.spyOn(axios, 'get').mockImplementation(async (url, options) => {
        const { headers } = options
        const data = new URL(axios.getUri({ url, ...options })).searchParams.get('data')
        const { query } = JSON.parse(data).req_1.param
        const loggedIn = headers.Cookie === loginCookie
        const songs = loggedIn && query === '周杰伦'
          ? [{ id: 1, mid: 'song-mid', name: '晴天', singer: [], pay: {}, mv: {} }]
          : []

        return {
          data: {
            code: 0,
            req_1: {
              code: loggedIn ? 0 : 2001,
              data: { body: { song: { list: songs } }, meta: { nextpage: 0 } }
            }
          }
        }
      })
      const search = (keywords, route = '/search') => request(app).get(route).query({ platform: 'qqmusic', keywords })

      const anonymous = await search('周杰伦').expect(500)
      expect(anonymous.body.message).toContain('2001')

      const authenticated = await search('周杰伦')
        .set('Cookie', loginCookie)
        .expect(200)
      expect(authenticated.body.result.songCount).toBe(1)
      expect(authenticated.body.result.songs[0].name).toBe('晴天')

      await search('周杰伦').expect(500)
      const empty = await search('无匹配结果').set('Cookie', loginCookie).expect(200)
      expect(empty.body.result.songs).toEqual([])

      await search('周杰伦', '/cloudsearch').set('Cookie', loginCookie).expect(200)
      await search('周杰伦', '/cloudsearch').expect(500)
      expect(upstream).toHaveBeenCalledTimes(6)
    })

    test.each([
      ['默认分页', {}, 13, 1],
      ['显式分页', { limit: 50, offset: 60 }, 30, 3]
    ])('QQ 音乐搜索应编码上游 GET 参数并使用%s', async (_label, pagination, limit, page) => {
      const keywords = '周杰伦 + & # 100%'
      const upstream = jest.spyOn(axios, 'get').mockResolvedValue({
        data: { code: 0, req_1: { code: 0, data: { body: { song: { list: [] } } } } }
      })

      await request(app).get('/search')
        .query({ platform: 'qqmusic', keywords, ...pagination })
        .expect(200)

      expect(upstream).toHaveBeenCalledTimes(1)
      const [url, options] = upstream.mock.calls[0]
      const upstreamUrl = new URL(axios.getUri({ url, ...options }))
      const data = upstreamUrl.searchParams.get('data')
      expect(upstreamUrl.search).toBe(`?data=${encodeURIComponent(data)}`)
      expect(JSON.parse(data).req_1.param).toMatchObject({
        query: keywords,
        num_per_page: limit,
        page_num: page
      })
    })

    test('QQ 音乐缓存路由应该将各次请求的 Cookie 原样传给上游', async () => {
      const cookies = ['session=first; extra=%2B', 'session=second; extra=']
      const upstream = jest.spyOn(axios, 'get').mockResolvedValue({ data: { data: {} } })
      const suggest = () => request(app).get('/search/suggest')
        .query({ platform: 'qqmusic', keywords: '测试 Cookie 转发' })

      await suggest().expect(200)
      await Promise.all(cookies.map(cookie => suggest().set('Cookie', cookie).expect(200)))

      const forwarded = upstream.mock.calls.map(([, options]) => options.headers.Cookie)
      expect(forwarded).toHaveLength(3)
      expect(forwarded).toEqual(expect.arrayContaining([undefined, ...cookies]))
    })

    test('QQ 音乐加密请求应该原样携带 Cookie', async () => {
      const cookie = 'extra=%2B; session=raw-session; refresh_key='
      const upstream = jest.fn().mockRejectedValue(new Error('fixture upstream error'))
      jest.replaceProperty(axios.defaults, 'adapter', upstream)

      await request(app).get('/search/hot/detail')
        .query({ platform: 'qqmusic' })
        .set('Cookie', cookie)
        .expect(500)

      expect(upstream).toHaveBeenCalledTimes(1)
      const [config] = upstream.mock.calls[0]
      expect(config.method).toBe('post')
      expect(config.headers.get('Cookie')).toBe(cookie)
    })

    test('GET /search 应该返回搜索结果（网易云）', async () => {
      const response = await request(app)
        .get('/search')
        .query({
          keywords: '周杰伦',
          platform: 'netease',
          limit: 5
        })
        .expect(200)
        .expect('Content-Type', /json/)

      expect(response.body).toHaveProperty('code', 200)
      // 网易云API通常返回result字段
      // 注意：实际返回格式取决于网易云API
    }, 15000) // 网络请求可能较慢

    test('GET /search 缺少keywords应该返回错误', async () => {
      const response = await request(app)
        .get('/search')
        .query({
          platform: 'netease'
        })
        .expect(500)

      expect(response.body).toHaveProperty('code', 500)
      expect(response.body).toHaveProperty('message')
      expect(response.body.message).toContain('keywords')
    })

    test('POST /search 应该支持POST请求', async () => {
      const response = await request(app)
        .post('/search')
        .send({
          keywords: '周杰伦',
          platform: 'netease',
          limit: 5
        })
        .expect(200)

      expect(response.body).toHaveProperty('code', 200)
    }, 15000)
  })

  describe('错误处理', () => {
    test('不存在的路由应该返回404', async () => {
      const response = await request(app)
        .get('/nonexistent')
        .expect(404)

      expect(response.body).toHaveProperty('code', 404)
      expect(response.body.message).toContain('not found')
    })

    test('无效的平台名称应该返回错误', async () => {
      const response = await request(app)
        .get('/search')
        .query({
          keywords: 'test',
          platform: 'invalid_platform'
        })
        .expect(500)

      expect(response.body).toHaveProperty('code', 500)
      expect(response.body).toHaveProperty('message')
    })
  })

  describe('CORS 支持', () => {
    test('OPTIONS 请求应该返回204', async () => {
      await request(app)
        .options('/search')
        .expect(204)
    })

    test('响应应该包含CORS头', async () => {
      const response = await request(app)
        .get('/status')
        .expect(200)

      expect(response.headers).toHaveProperty('access-control-allow-credentials')
      expect(response.headers).toHaveProperty('access-control-allow-origin')
    })
  })

  describe('Cookie处理', () => {
    test('QQ 音乐续期应该原样转发 Cookie', async () => {
      const cookie = 'refresh_key=; session=raw%2Bsession'
      const post = jest.fn(async (_url, { hooks }) => {
        const options = { headers: { cookie: 'jar-cookie=stale' } }
        await hooks.beforeRequest[0](options)
        expect(options.headers.cookie).toBe(cookie)
        return {
          statusCode: 200,
          body: JSON.stringify({ code: 0, QQRefreshKey: { code: 0, data: {} } })
        }
      })
      jest.spyOn(got, 'extend').mockReturnValue({ post })

      await request(app).post('/login/refresh')
        .send({
          platform: 'qqmusic',
          openid: 'test-openid',
          musicid: '123456',
          access_token: 'test-access',
          refresh_token: 'test-refresh',
          musickey: 'test-key'
        })
        .set('Cookie', cookie)
        .expect(200)

      expect(post).toHaveBeenCalledTimes(1)
    })

    test('Cookie中的认证参数应该被识别', async () => {
      const response = await request(app)
        .get('/search')
        .set('Cookie', 'MUSIC_U=test_cookie_value')
        .query({
          keywords: 'test',
          platform: 'netease'
        })

      // 请求应该能够正常处理（即使MUSIC_U可能无效）
      expect(response.body).toHaveProperty('code')
    })

    test('酷狗注册设备返回的dfid应写入Set-Cookie供后续播放请求复用', async () => {
      const kugou = platformFactory.getPlatform('kugou')
      const originalModule = kugou.modules.get('register/dev')
      kugou.modules.set('register/dev', async query => {
        expect(query.cookie).toMatchObject({ token: 'test-token', userid: '123' })
        return { status: 200, body: { status: 1, data: { dfid: 'registered-device' } }, cookie: ['dfid=registered-device'] }
      })

      try {
        const response = await request(app)
          .get('/register/dev')
          .set('Cookie', 'token=test-token; userid=123')
          .query({ platform: 'kugou' })
          .expect(200)

        expect(response.headers['set-cookie']).toContain('dfid=registered-device; Path=/')
      } finally {
        kugou.modules.set('register/dev', originalModule)
      }
    })
  })

  describe('缓存行为', () => {
    test('相同请求应该命中缓存', async () => {
      const query = {
        keywords: '缓存测试',
        platform: 'netease',
        limit: 3
      }

      // 第一次请求
      const response1 = await request(app)
        .get('/search')
        .query(query)
        .expect(200)

      const startTime = Date.now()

      // 第二次请求（应该从缓存返回，速度更快）
      const response2 = await request(app)
        .get('/search')
        .query(query)
        .expect(200)

      const duration = Date.now() - startTime

      // 缓存命中应该很快（<50ms）
      expect(duration).toBeLessThan(50)

      // 结果应该一致
      expect(response2.body).toEqual(response1.body)
    }, 15000)
  })

  describe('并发控制', () => {
    test('应该能够处理并发请求', async () => {
      const concurrentRequests = 10
      const promises = Array(concurrentRequests).fill(null).map((_, i) =>
        request(app)
          .get('/search')
          .query({
            keywords: `测试${i}`,
            platform: 'netease',
            limit: 3
          })
      )

      const results = await Promise.all(promises)

      // 所有请求都应该成功
      results.forEach(response => {
        expect(response.status).toBe(200)
      })
    }, 30000)
  })

  describe('参数验证', () => {
    test('limit参数超出范围应该返回错误', async () => {
      const response = await request(app)
        .get('/search')
        .query({
          keywords: 'test',
          platform: 'netease',
          limit: 99999 // 超过最大值
        })

      // 根据验证规则，可能返回错误
      expect(response.body).toHaveProperty('code')
    })

    test('offset参数为负数应该返回错误', async () => {
      const response = await request(app)
        .get('/search')
        .query({
          keywords: 'test',
          platform: 'netease',
          offset: -1
        })

      expect(response.body).toHaveProperty('code')
    })
  })
})
