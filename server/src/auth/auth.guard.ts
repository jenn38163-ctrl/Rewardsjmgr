import {
  Injectable,
  CanActivate,
  ExecutionContext,
  UnauthorizedException,
  Logger,
} from '@nestjs/common';
import * as admin from 'firebase-admin';
import { Request } from 'express';

export interface AuthenticatedUser {
  uid: string;
  email?: string;
  name?: string;
  role: string;
}

export interface AuthenticatedRequest extends Request {
  user: AuthenticatedUser;
}

@Injectable()
export class AuthGuard implements CanActivate {
  private readonly logger = new Logger(AuthGuard.name);
  private isFirebaseInitialized = false;

  constructor() {
    try {
      if (admin.apps.length === 0) {
        admin.initializeApp({
          credential: admin.credential.applicationDefault(),
          projectId: process.env.FIREBASE_PROJECT_ID,
        });
        this.logger.log('Successfully initialized Firebase Admin SDK.');
      }
      this.isFirebaseInitialized = true;
    } catch (e: any) {
      this.logger.warn(
        `Firebase Admin SDK uninitialized (expected in local/offline sandbox development): ${e.message}`,
      );
    }
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const authHeader = request.headers['authorization'];
    const isProduction = process.env.NODE_ENV === 'production';

    if (!authHeader || typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
      if (!isProduction && process.env.ALLOW_SANDBOX_AUTH === 'true') {
        const mockUser = request.headers['x-mock-user-id'];
        if (typeof mockUser === 'string' && mockUser.trim().length > 0) {
          request.user = {
            uid: mockUser.trim(),
            email: 'developer@rewards.io',
            name: 'Developer Sandbox',
            role: 'user',
          };
          return true;
        }
      }
      throw new UnauthorizedException('Missing or malformed Authorization header');
    }

    const token = authHeader.slice(7).trim();
    if (!token) {
      throw new UnauthorizedException('Empty bearer token');
    }

    if (!this.isFirebaseInitialized) {
      if (isProduction) {
        throw new UnauthorizedException(
          'Security Configuration Error: Firebase Admin SDK is uninitialized in Production.',
        );
      }
      throw new UnauthorizedException('Firebase Admin SDK is not initialized.');
    }

    try {
      // checkRevoked = true verifies against Firebase Auth revocation list and validates exp/iat/sig
      const decodedToken = await admin.auth().verifyIdToken(token, true);

      const expectedProjectId = process.env.FIREBASE_PROJECT_ID;
      if (expectedProjectId && decodedToken.aud !== expectedProjectId) {
        throw new UnauthorizedException('Token audience mismatch');
      }
      if (
        expectedProjectId &&
        decodedToken.iss !== `https://securetoken.google.com/${expectedProjectId}`
      ) {
        throw new UnauthorizedException('Token issuer mismatch');
      }

      request.user = {
        uid: decodedToken.uid,
        email: decodedToken.email,
        name: decodedToken.name,
        role: (decodedToken.role as string) || 'user',
      };
      return true;
    } catch (error: any) {
      this.logger.warn(`Firebase token verification failed: ${error.message}`);
      throw new UnauthorizedException('Invalid or expired authentication token');
    }
  }
}

export { AuthGuard as FirebaseAuthGuard };
