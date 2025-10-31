import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { existsSync, readFileSync, cpSync, readdirSync, mkdirSync } from 'fs';
import * as path from 'path';
import { Bucket, BlockPublicAccess } from 'aws-cdk-lib/aws-s3';
import { BucketDeployment, Source } from 'aws-cdk-lib/aws-s3-deployment';
import {
  Distribution,
  AllowedMethods,
  ViewerProtocolPolicy,
  CachePolicy,
  CacheQueryStringBehavior,
  CacheHeaderBehavior,
  CacheCookieBehavior,
  CachedMethods,
  OriginRequestPolicy,
  Function as CloudfrontFunction,
  FunctionCode,
  FunctionEventType,
  type BehaviorOptions,
} from 'aws-cdk-lib/aws-cloudfront';
import { HttpOrigin, S3Origin } from 'aws-cdk-lib/aws-cloudfront-origins';
import {
  Code,
  Function as CdkFunction,
  FunctionUrlAuthType,
  InvokeMode,
  Runtime,
} from 'aws-cdk-lib/aws-lambda';
import { SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import {
  AttributeType,
  Billing,
  TableV2 as Table,
} from 'aws-cdk-lib/aws-dynamodb';
import { Queue } from 'aws-cdk-lib/aws-sqs';
import { Duration, Fn, RemovalPolicy, Stack } from 'aws-cdk-lib';
import { CustomResource } from 'aws-cdk-lib';
import { Provider } from 'aws-cdk-lib/custom-resources';
import { RetentionDays } from 'aws-cdk-lib/aws-logs';
import { IGrantable } from 'aws-cdk-lib/aws-iam';

type BaseFunction = {
  handler: string;
  bundle: string;
};

type OpenNextFunctionOrigin = BaseFunction & {
  type: 'function';
  streaming?: boolean;
};

type OpenNextS3Origin = {
  type: 's3';
  originPath: string;
  copy: {
    from: string;
    to: string;
    cached: boolean;
    versionedSubDir?: string;
  }[];
};

type OpenNextOrigin = OpenNextFunctionOrigin | OpenNextS3Origin;

interface OpenNextOutput {
  origins: {
    s3: OpenNextS3Origin;
    default: OpenNextFunctionOrigin;
    imageOptimizer: OpenNextFunctionOrigin;
    [key: string]: OpenNextOrigin;
  };
  behaviors: {
    pattern: string;
    origin?: string;
    edgeFunction?: string;
  }[];
  additionalProps?: {
    initializationFunction?: BaseFunction;
    revalidationFunction?: BaseFunction;
  };
}

export class InfraStack extends cdk.Stack {
  public readonly distribution: Distribution;
  private readonly appPath: string;

  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    this.appPath = path.resolve(__dirname, '../../www');
    const openNextPath = path.join(this.appPath, '.open-next');
    const outputPath = path.join(openNextPath, 'open-next.output.json');

    if (!existsSync(openNextPath) || !existsSync(outputPath)) {
      throw new Error(
        `OpenNext のビルド成果物が見つかりませんでした: ${openNextPath}. ` +
          'まず `pnpm --filter www build` と `npx @opennextjs/aws build` を実行してください。'
      );
    }

    const openNextOutput = JSON.parse(
      readFileSync(outputPath, 'utf-8')
    ) as OpenNextOutput;

    const siteBucket = new Bucket(this, 'OpenNextAssetsBucket', {
      publicReadAccess: false,
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      autoDeleteObjects: true,
      removalPolicy: RemovalPolicy.DESTROY,
      enforceSSL: true,
    });

    const revalidationTable = new Table(this, 'OpenNextRevalidationTable', {
      partitionKey: { name: 'tag', type: AttributeType.STRING },
      sortKey: { name: 'path', type: AttributeType.STRING },
      pointInTimeRecovery: true,
      billing: Billing.onDemand(),
      globalSecondaryIndexes: [
        {
          indexName: 'revalidate',
          partitionKey: { name: 'path', type: AttributeType.STRING },
          sortKey: { name: 'revalidatedAt', type: AttributeType.NUMBER },
        },
      ],
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const revalidationQueue = new Queue(this, 'OpenNextRevalidationQueue', {
      fifo: true,
      receiveMessageWaitTime: Duration.seconds(20),
    });

    const environment = {
      CACHE_BUCKET_NAME: siteBucket.bucketName,
      CACHE_BUCKET_KEY_PREFIX: '_cache',
      CACHE_BUCKET_REGION: Stack.of(this).region,
      REVALIDATION_QUEUE_URL: revalidationQueue.queueUrl,
      REVALIDATION_QUEUE_REGION: Stack.of(this).region,
      CACHE_DYNAMO_TABLE: revalidationTable.tableName,
      BUCKET_NAME: siteBucket.bucketName,
      BUCKET_KEY_PREFIX: '_assets',
    };

    const grantCommonPermissions = (grantee: IGrantable) => {
      siteBucket.grantReadWrite(grantee);
      revalidationTable.grantReadWriteData(grantee);
      revalidationQueue.grantSendMessages(grantee);
    };

    this.createTableBootstrap(openNextPath, revalidationTable);

    const revalidationFnBundle =
      openNextOutput.additionalProps?.revalidationFunction?.bundle;
    if (revalidationFnBundle) {
      const resolvedBundle = this.resolveAssetPath(
        openNextPath,
        revalidationFnBundle
      );
      if (existsSync(resolvedBundle)) {
        const revalidationFn = new CdkFunction(
          this,
          'OpenNextRevalidationWorker',
          {
            runtime: Runtime.NODEJS_18_X,
            handler:
              openNextOutput.additionalProps?.revalidationFunction?.handler ??
              'index.handler',
            code: Code.fromAsset(resolvedBundle),
            timeout: Duration.seconds(30),
            environment,
          }
        );
        revalidationFn.addEventSource(
          new SqsEventSource(revalidationQueue, { batchSize: 5 })
        );
        siteBucket.grantReadWrite(revalidationFn);
        revalidationTable.grantReadWriteData(revalidationFn);
        revalidationQueue.grantConsumeMessages(revalidationFn);
      }
    }

    const origins = this.createOrigins({
      scope: this,
      openNextPath,
      output: openNextOutput,
      bucket: siteBucket,
      grant: grantCommonPermissions,
      environment,
    });

    const serverCachePolicy = new CachePolicy(
      this,
      'OpenNextServerCachePolicy',
      {
        queryStringBehavior: CacheQueryStringBehavior.all(),
        headerBehavior: CacheHeaderBehavior.allowList(
          'accept',
          'accept-encoding',
          'rsc',
          'next-router-prefetch',
          'next-router-state-tree',
          'next-url',
          'x-prerender-revalidate'
        ),
        cookieBehavior: CacheCookieBehavior.none(),
        defaultTtl: Duration.days(0),
        maxTtl: Duration.days(365),
        minTtl: Duration.days(0),
      }
    );
    const staticCachePolicy = CachePolicy.CACHING_OPTIMIZED;

    const cfFunction = new CloudfrontFunction(this, 'OpenNextHeaderFunction', {
      code: FunctionCode.fromInline(`
        function handler(event) {
          var request = event.request;
          request.headers["x-forwarded-host"] = request.headers.host;
          return request;
        }
      `),
    });

    this.distribution = new Distribution(this, 'OpenNextDistribution', {
      defaultBehavior: {
        origin: origins.default,
        viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: AllowedMethods.ALLOW_GET_HEAD_OPTIONS,
        cachedMethods: CachedMethods.CACHE_GET_HEAD_OPTIONS,
        cachePolicy: serverCachePolicy,
        originRequestPolicy: OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
        functionAssociations: [
          {
            function: cfFunction,
            eventType: FunctionEventType.VIEWER_REQUEST,
          },
        ],
      },
      additionalBehaviors: openNextOutput.behaviors
        .filter((behavior) => behavior.pattern !== '*')
        .reduce<Record<string, BehaviorOptions>>(
          (acc, behavior) => {
            const origin =
              behavior.origin && origins[behavior.origin]
                ? origins[behavior.origin]
                : origins.default;
            acc[behavior.pattern] = {
              origin,
              viewerProtocolPolicy:
                ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
              allowedMethods: AllowedMethods.ALLOW_GET_HEAD_OPTIONS,
              cachedMethods: CachedMethods.CACHE_GET_HEAD_OPTIONS,
              cachePolicy:
                behavior.origin === 's3'
                  ? staticCachePolicy
                  : serverCachePolicy,
              originRequestPolicy:
                behavior.origin === 's3'
                  ? undefined
                  : OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
              functionAssociations: [
                {
                  function: cfFunction,
                  eventType: FunctionEventType.VIEWER_REQUEST,
                },
              ],
            };
            return acc;
          },
          {}
        ),
    });

    new cdk.CfnOutput(this, 'OpenNextDistributionDomain', {
      value: this.distribution.domainName,
    });
  }

  private createTableBootstrap(openNextPath: string, table: Table) {
    const providerAsset = path.join(openNextPath, 'dynamodb-provider');
    if (!existsSync(providerAsset)) {
      return;
    }

    const insertFn = new CdkFunction(this, 'OpenNextRevalidationSeeder', {
      runtime: Runtime.NODEJS_18_X,
      handler: 'index.handler',
      code: Code.fromAsset(providerAsset),
      timeout: Duration.minutes(15),
      memorySize: 128,
      environment: {
        CACHE_DYNAMO_TABLE: table.tableName,
      },
    });
    table.grantWriteData(insertFn);

    const provider = new Provider(this, 'OpenNextRevalidationProvider', {
      onEventHandler: insertFn,
      logRetention: RetentionDays.ONE_DAY,
    });

    new CustomResource(this, 'OpenNextRevalidationBootstrap', {
      serviceToken: provider.serviceToken,
      properties: {
        version: Date.now().toString(),
      },
    });
  }

  private createOrigins(params: {
    scope: Construct;
    openNextPath: string;
    output: OpenNextOutput;
    bucket: Bucket;
    grant: (grantee: cdk.aws_iam.IGrantable) => void;
    environment: Record<string, string>;
  }) {
    const { openNextPath, output, bucket, grant, environment } = params;
    const {
      s3: s3Origin,
      default: defaultOrigin,
      imageOptimizer,
      ...rest
    } = output.origins;

    for (const copy of s3Origin.copy) {
      const assetPath = this.resolveAssetPath(openNextPath, copy.from);
      if (!existsSync(assetPath)) {
        throw new Error(`S3 アセットが見つかりません: ${assetPath}`);
      }
      new BucketDeployment(this, `OpenNextAssets${this.sanitizeId(copy.to)}`, {
        sources: [Source.asset(assetPath)],
        destinationBucket: bucket,
        destinationKeyPrefix: copy.to,
        prune: false,
      });
    }

    const origins: Record<string, HttpOrigin | S3Origin> = {
      s3: new S3Origin(bucket, {
        originPath: s3Origin.originPath,
      }),
      default: this.createFunctionOrigin(
        'default',
        defaultOrigin,
        openNextPath,
        environment,
        grant
      ),
      imageOptimizer: this.createFunctionOrigin(
        'imageOptimizer',
        imageOptimizer,
        openNextPath,
        environment,
        grant
      ),
    };

    for (const [key, origin] of Object.entries(rest)) {
      if (origin.type === 'function') {
        origins[key] = this.createFunctionOrigin(
          key,
          origin,
          openNextPath,
          environment,
          grant
        );
      }
    }

    return origins;
  }

  private createFunctionOrigin(
    id: string,
    origin: OpenNextFunctionOrigin,
    openNextPath: string,
    environment: Record<string, string>,
    grant: (grantee: cdk.aws_iam.IGrantable) => void
  ) {
    const bundlePath = this.resolveAssetPath(openNextPath, origin.bundle);
    if (!existsSync(bundlePath)) {
      throw new Error(`Lambda バンドルが見つかりません: ${bundlePath}`);
    }

    this.ensurePnpmPackage(bundlePath, '@swc/helpers');
    this.ensurePnpmPackage(bundlePath, 'styled-jsx');
    this.ensurePnpmPackage(bundlePath, '@next/env');

    const fn = new CdkFunction(this, `OpenNext${this.sanitizeId(id)}Fn`, {
      runtime: Runtime.NODEJS_18_X,
      handler: origin.handler,
      code: Code.fromAsset(bundlePath),
      environment,
      memorySize: 1024,
    });
    grant(fn);

    const fnUrl = fn.addFunctionUrl({
      authType: FunctionUrlAuthType.NONE,
      invokeMode: origin.streaming
        ? InvokeMode.RESPONSE_STREAM
        : InvokeMode.BUFFERED,
    });

    return new HttpOrigin(Fn.parseDomainName(fnUrl.url));
  }

  private resolveAssetPath(basePath: string, assetPath: string) {
    if (path.isAbsolute(assetPath)) {
      return assetPath;
    }
    if (assetPath.startsWith('.open-next/')) {
      return path.join(this.appPath, assetPath);
    }
    return path.join(basePath, assetPath);
  }

  private sanitizeId(value: string) {
    return value.replace(/[^A-Za-z0-9]/g, '');
  }

  private ensurePnpmPackage(bundlePath: string, packageName: string) {
    const nodeModulesPath = path.join(bundlePath, 'node_modules');
    const packagePath = path.join(
      nodeModulesPath,
      ...packageName.split('/')
    );
    if (existsSync(packagePath)) {
      return;
    }
    const pnpmDir = path.join(nodeModulesPath, '.pnpm');
    if (!existsSync(pnpmDir)) {
      return;
    }
    const normalized = packageName.startsWith('@')
      ? packageName.replace('/', '+')
      : packageName;
    const prefix = `${normalized}@`;
    const candidate = readdirSync(pnpmDir).find((entry) =>
      entry.startsWith(prefix)
    );
    if (!candidate) {
      return;
    }
    const source = path.join(pnpmDir, candidate, 'node_modules', ...packageName.split('/'));
    if (!existsSync(source)) {
      return;
    }
    mkdirSync(path.dirname(packagePath), { recursive: true });
    cpSync(source, packagePath, { recursive: true });
  }
}
